# Changelog

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.1.1 to ^3.1.2
  * devDependencies
    * @webda/shell bumped from ^3.1.1 to ^3.1.2

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.1.2 to ^3.2.0
  * devDependencies
    * @webda/shell bumped from ^3.1.2 to ^3.1.3

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.2.0 to ^3.2.1
  * devDependencies
    * @webda/shell bumped from ^3.1.3 to ^3.1.4

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.2.1 to ^3.2.2
  * devDependencies
    * @webda/shell bumped from ^3.1.4 to ^3.1.5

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
    * @webda/core bumped from ^3.8.1 to ^3.9.0
  * devDependencies
    * @webda/shell bumped from ^3.6.1 to ^3.6.2

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.9.0 to ^3.9.1
  * devDependencies
    * @webda/shell bumped from ^3.6.2 to ^3.6.3

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.11.0 to ^3.11.1
  * devDependencies
    * @webda/shell bumped from ^3.8.0 to ^3.8.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.11.1 to ^3.11.2
  * devDependencies
    * @webda/shell bumped from ^3.8.1 to ^3.8.2

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.13.0 to ^3.13.1
    * @webda/runtime bumped from ^3.3.0 to ^3.3.1
  * devDependencies
    * @webda/shell bumped from ^3.9.1 to ^3.9.2

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.13.1 to ^3.13.2
    * @webda/runtime bumped from ^3.3.1 to ^3.3.2
  * devDependencies
    * @webda/shell bumped from ^3.9.2 to ^3.9.3

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.13.2 to ^3.14.0
    * @webda/runtime bumped from ^3.3.2 to ^3.4.0
  * devDependencies
    * @webda/shell bumped from ^3.9.3 to ^3.9.4

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.14.0 to ^3.15.0
    * @webda/runtime bumped from ^3.4.0 to ^3.5.0
  * devDependencies
    * @webda/shell bumped from ^3.9.4 to ^3.10.0

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.15.0 to ^3.15.1
    * @webda/runtime bumped from ^3.5.0 to ^3.5.1
  * devDependencies
    * @webda/shell bumped from ^3.10.0 to ^3.10.1

### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.15.1 to ^3.16.0
    * @webda/runtime bumped from ^3.5.1 to ^3.5.2
  * devDependencies
    * @webda/shell bumped from ^3.10.1 to ^3.11.0

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/graphql-v4.0.0-rc.2...graphql-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

* **security:** website '*' no longer allows credentials; a regex: origin cannot use backreferences, lookaround nor word boundaries; OriginFilter and WebsiteOriginFilter are removed.
* **core:** await the listeners of the operation events and complete the audit entry ([#1394](https://github.com/loopingz/webda.io/issues/1394))
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **core,postgres,runtime:** `/ready` stays at 200 with `degraded: true` while the connection is lost, a NUL character is a 400, and each process has its own identifier in the cluster.
* **core:** a large invalid input gets its first error only, and a validation that takes too long is a 503.
* **oauth:** a custom login page must honour `prompt=login`, and the other redirect schemes go in `registrationRedirectPatterns`.
* **auth:** the pages that link an account through the login url add `link=1`, and a certificate needs an existing user.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **core:** build the modules again and read the warnings of the start. An application without `webda.namespace` serves its own models, and no longer the ones of the framework.
* **core:** a client must send the real parent, not a placeholder. Declare the parent optional where an object may have none; the stored objects without their required parent are not found by the nested routes.
* **core:** a link to a missing or unreadable object is a 400: list the exceptions in `getUnverifiedLinks()`. Add `"additionalProperties": true` to a hand-written schema that accepts unknown properties.
* **core,graphql,grpc,mcp:** a client with an access token must renew it and connect again. The authorizers are called again during a stream, with `renewal: true`, and a cleanup after the end of a session uses `runAsSystem`.
* **runtime:** the model must implement `canInvite()` and hide the pending invitations with `@serverOnly`. The pending invitations of version 3 must be sent again.
* **core,graphql:** `Session.login()` clears `session.roles`: write your own values after the login. A user model that overrides `getRoles()` decides.
* **graphql:** the introspection is off outside the debug mode, a body over 1 MiB is a 413, and a list without `LIMIT` counts for 1,000 objects. Throw a `WebdaError` for a message that the client must read.
* **core,offline,iam:** correct the unknown entries of `models`, after moving their objects from the default store. A markdown text over 262,144 characters is refused unless `maxMarkdownLength` is raised.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **ql:** `LIKE` matches the whole value everywhere: write `'%adm%'` for a part of it, in the permission queries too. `ComparisonExpression.likeToRegex()` is replaced by `WebdaQL.likeMatch()`.
* **core:** a state-changing request whose `Origin` is not the API's own nor an allowed one is refused with 403 whatever the session, unless it only carries a Bearer token or a Hawk signature. `csrfOrigins` takes exact origins, not regular expressions.
* **core:** the API contracts of a model that declares the return type of its `toDTO()` or `toJSON()` follow it.
* **core:** a rule that names an operation that is not registered stops the start of the application.
* **core:** refuse a request whose body cannot be read ([#1309](https://github.com/loopingz/webda.io/issues/1309))
* **graphql:** authorize a subscription and a list query like their operation ([#1313](https://github.com/loopingz/webda.io/issues/1313))
* **core:** authorize an operation before reading its input ([#1311](https://github.com/loopingz/webda.io/issues/1311))
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* the `_` attributes of the framework models (`_user`, `_avatar`...) leave their Input schema and the `__` ones (`__profile`, `__data`...) their Input and Output schemas. The generated contracts (OpenAPI, gRPC) change accordingly.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* [@server](https://github.com/server)Only attributes, and annotations for the _ and __ prefixes ([#1261](https://github.com/loopingz/webda.io/issues/1261)) ([2101538](https://github.com/loopingz/webda.io/commit/2101538b1dbd599efea00c9ff49d6f0b1a0aa287))
* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** await the listeners of the operation events and complete the audit entry ([#1394](https://github.com/loopingz/webda.io/issues/1394)) ([464dc9e](https://github.com/loopingz/webda.io/commit/464dc9e959b590229f53211da724d68a0c3689f4))
* **core:** keep models and operations out of the domain with @Restrict ([#1276](https://github.com/loopingz/webda.io/issues/1276)) ([c8bbd7b](https://github.com/loopingz/webda.io/commit/c8bbd7b6d0b87225493089925b001d7fe4ecd277))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* **models:** toDTOAsync() for a public form that reads other objects ([#1408](https://github.com/loopingz/webda.io/issues/1408)) ([d2fa8ca](https://github.com/loopingz/webda.io/commit/d2fa8cac242d68e4bf0ed63fb063451fff55b147))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* **sdk:** generate a client in another language with the generator of that language ([#1400](https://github.com/loopingz/webda.io/issues/1400)) ([ea67c17](https://github.com/loopingz/webda.io/commit/ea67c17619f1889498be03c3bbd5188c1e19c9a1))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **auth:** link an account only on request and refuse the deleted users ([#1373](https://github.com/loopingz/webda.io/issues/1373)) ([521d15f](https://github.com/loopingz/webda.io/commit/521d15f4e1210e76998b6c7de46d4cb07038fe20))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,graphql,grpc,mcp:** end the open connections with their session ([#1366](https://github.com/loopingz/webda.io/issues/1366)) ([c7aeff0](https://github.com/loopingz/webda.io/commit/c7aeff04572564e8375631aafa4a3e5e68a55ef9))
* **core,graphql,mcp:** one pipeline for queries, subscriptions and nested calls, with output validation in the tests ([#1425](https://github.com/loopingz/webda.io/issues/1425)) ([7f448a3](https://github.com/loopingz/webda.io/commit/7f448a3d6817aef2a1c017141d06135217abe6fa))
* **core,graphql:** keep the roles of a session in step with its user ([#1349](https://github.com/loopingz/webda.io/issues/1349)) ([1565347](https://github.com/loopingz/webda.io/commit/156534755567f4aa9b21bd4b445969685f6147ec))
* **core,graphql:** keep the server running when a WebSocket connection breaks ([#1343](https://github.com/loopingz/webda.io/issues/1343)) ([e373df9](https://github.com/loopingz/webda.io/commit/e373df944897382d926c0e3e4e7e5d836828cbc1))
* **core,offline,graphql,async:** one authorization per WebSocket call, sync keeps the error of an authorizer ([#1442](https://github.com/loopingz/webda.io/issues/1442)) ([74f90a6](https://github.com/loopingz/webda.io/commit/74f90a618aea7f662d33636dc81b99d146fa297a))
* **core,offline,iam:** report silent misconfigurations, bound the parsing of markdown, and keep offline changes ([#1360](https://github.com/loopingz/webda.io/issues/1360)) ([ea45ea8](https://github.com/loopingz/webda.io/commit/ea45ea84b8e8d5e9e750676f029d6fea43231097))
* **core,postgres,runtime:** recover each instance after a lost connection ([#1382](https://github.com/loopingz/webda.io/issues/1382)) ([dd0338d](https://github.com/loopingz/webda.io/commit/dd0338d6b3a513aa89a3214434f392f1e83a568b))
* **core,workflow,graphql:** apply a rolled-back configuration, wait for the stop time a service declares, refuse actions without input schema ([#1440](https://github.com/loopingz/webda.io/issues/1440)) ([5819cc7](https://github.com/loopingz/webda.io/commit/5819cc7df53835985fd0afc353c96008e75d73ec))
* **core:** apply every exclusion and every permission rule of a model ([#1361](https://github.com/loopingz/webda.io/issues/1361)) ([98d4bf9](https://github.com/loopingz/webda.io/commit/98d4bf98a6b551303eed76c2d00f118509053f1f))
* **core:** authorize an operation before reading its input ([#1311](https://github.com/loopingz/webda.io/issues/1311)) ([4ef99e9](https://github.com/loopingz/webda.io/commit/4ef99e966d70f42f0c176978cc243f68fc261257))
* **core:** check links, unknown properties and dry runs like the real call ([#1344](https://github.com/loopingz/webda.io/issues/1344)) ([f93b003](https://github.com/loopingz/webda.io/commit/f93b0039925e39b8df7a8774febdbe74b5be0703))
* **core:** check the origin of every request that can use ambient credentials ([#1329](https://github.com/loopingz/webda.io/issues/1329)) ([a6b5ec2](https://github.com/loopingz/webda.io/commit/a6b5ec21b5ff1f36436ac00c736675813670431a))
* **core:** drop the keys shadowing an Object.prototype member from client input ([#1266](https://github.com/loopingz/webda.io/issues/1266)) ([d8f0d67](https://github.com/loopingz/webda.io/commit/d8f0d67eca55e02c0ad94ef8e61b207a2df8b0ef))
* **core:** find an object only under the parents of its nested route, require the parent ([#1327](https://github.com/loopingz/webda.io/issues/1327)) ([79ea4ce](https://github.com/loopingz/webda.io/commit/79ea4ce4f432263340398e2fa3f134c82f3d0970))
* **core:** limit a client query to the attributes the model returns ([#1307](https://github.com/loopingz/webda.io/issues/1307)) ([17e6eb6](https://github.com/loopingz/webda.io/commit/17e6eb663ce47a9c6c0f97e75c290a40435deef3))
* **core:** limit the time and the memory of an input validation ([#1378](https://github.com/loopingz/webda.io/issues/1378)) ([7278a83](https://github.com/loopingz/webda.io/commit/7278a83ef9e8646a25ae7a328e16a26b9907ea9d))
* **core:** read a request body in time proportional to its size ([#1310](https://github.com/loopingz/webda.io/issues/1310)) ([e5fedac](https://github.com/loopingz/webda.io/commit/e5fedac266df1fa5ec5eafc4abc41c5b0a3dab96))
* **core:** refuse a request whose body cannot be read ([#1309](https://github.com/loopingz/webda.io/issues/1309)) ([ded409f](https://github.com/loopingz/webda.io/commit/ded409f55fe5cc6756c37f80f296c23b93ebd5bf))
* **core:** refuse to start on a rule that names no operation ([#1314](https://github.com/loopingz/webda.io/issues/1314)) ([eb15a47](https://github.com/loopingz/webda.io/commit/eb15a470e064f161a5010a24857629bb7c85c374))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **graphql:** apply maxOperationsPerRequest over the WebSocket ([0e2f552](https://github.com/loopingz/webda.io/commit/0e2f5529edfd48aaff4c257192a0923d1d856be2))
* **graphql:** authorize a subscription and a list query like their operation ([#1313](https://github.com/loopingz/webda.io/issues/1313)) ([6e2861c](https://github.com/loopingz/webda.io/commit/6e2861c6f6d6d8da0f5465589a30de11fd8ab43c))
* **graphql:** bound the work of a request and keep internal errors on the server ([#1348](https://github.com/loopingz/webda.io/issues/1348)) ([6b76d2f](https://github.com/loopingz/webda.io/commit/6b76d2f70a4216e32d4e5be047b96b3a840130b2))
* **graphql:** count model mutations, relation queries and totals in the limit ([a203f07](https://github.com/loopingz/webda.io/commit/a203f07d9688d6cef5dfb7343bffbc45385593fd))
* **graphql:** count root lists and aggregate fields in the operation limit ([6934922](https://github.com/loopingz/webda.io/commit/693492298b03f65de61a4d498a6dd1a6c04408ba))
* **graphql:** give each Aggregate field the value of its own subscription ([0193344](https://github.com/loopingz/webda.io/commit/0193344cd30c7801b4b6fcc107ec6f627b071e46))
* **graphql:** read through the model operations, with a cross-transport parity test ([#1413](https://github.com/loopingz/webda.io/issues/1413)) ([fc71b1a](https://github.com/loopingz/webda.io/commit/fc71b1a8c04c91b3b55ff9f3c71e9ef37620760d))
* **graphql:** return the public form of models ([#1290](https://github.com/loopingz/webda.io/issues/1290)) ([71c9573](https://github.com/loopingz/webda.io/commit/71c95735adb899214dd50e4a8be4b7bbe3a796aa))
* **graphql:** run the WebSocket requests as their caller ([46338f6](https://github.com/loopingz/webda.io/commit/46338f6ead71f2b7e071ee4e74c3b0a16bfe93ed))
* **graphql:** take the key field of a model on its update and delete mutations ([#1402](https://github.com/loopingz/webda.io/issues/1402)) ([f0815ea](https://github.com/loopingz/webda.io/commit/f0815eadb4e702355def1dcad4deb28b8216c802)), refs [#1105](https://github.com/loopingz/webda.io/issues/1105)
* **oauth:** honour the requests for a new login and check the unknown clients ([#1376](https://github.com/loopingz/webda.io/issues/1376)) ([45e9d36](https://github.com/loopingz/webda.io/commit/45e9d36f4be90221fd737bcd69a7dc976863f49d))
* **offline,graphql,mcp,core:** sync applies the rules of the model operations, one authorization per subscription ([#1437](https://github.com/loopingz/webda.io/issues/1437)) ([fd15015](https://github.com/loopingz/webda.io/commit/fd150159dbda36b3d9c45219316887ecec49319d))
* **ql:** match LIKE in linear time and bound the work of a query ([#1346](https://github.com/loopingz/webda.io/issues/1346)) ([d0ce7d7](https://github.com/loopingz/webda.io/commit/d0ce7d7d7ead707d82f916d4f288c41bd91c2a95))
* **runtime:** give an invitation to who proved the address, and repair the runtime services ([#1351](https://github.com/loopingz/webda.io/issues/1351)) ([66dd511](https://github.com/loopingz/webda.io/commit/66dd5116770e4a471586371516405593b017fab5))
* **security:** safe patterns, credentialed CORS, upload limits and the other review findings ([#1418](https://github.com/loopingz/webda.io/issues/1418)) ([787c604](https://github.com/loopingz/webda.io/commit/787c604c27041dcd0cb8441341810360c0b692a7))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/runtime bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/graphql-v4.0.0-rc.1...graphql-v4.0.0-rc.2) (2026-12-12)


### Bug Fixes

* **graphql:** gate model CRUD mutations on DomainService operations ([#1223](https://github.com/loopingz/webda.io/issues/1223)) ([537254f](https://github.com/loopingz/webda.io/commit/537254f67f70fe34a22d4855e4665689e4455fff))
* **graphql:** remove uncovered optional chaining branches in CRUD mutations ([ac14566](https://github.com/loopingz/webda.io/commit/ac14566fdf625fecc6585f769ab2707923117734))
* route lookups leave the request parameters, a missing key is a typed 404 ([#1231](https://github.com/loopingz/webda.io/issues/1231)) ([2cf7e25](https://github.com/loopingz/webda.io/commit/2cf7e25ccf5375144b436a4342026d9dac9acfd6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/ql bumped to 4.0.0-rc.2
    * @webda/runtime bumped to 4.0.0-rc.2
    * @webda/utils bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/graphql-v4.0.0-beta.14...graphql-v4.0.0-rc.1) (2026-11-14)


### Features

* **core:** client queries are not HTML-sanitized, their literals are per attribute ([#1081](https://github.com/loopingz/webda.io/issues/1081)) ([83f6be0](https://github.com/loopingz/webda.io/commit/83f6be062cbf954c62e754a5b742181de7b273c0))
* **core:** per-attribute opt-out of input HTML sanitization ([#1076](https://github.com/loopingz/webda.io/issues/1076)) ([3f43c45](https://github.com/loopingz/webda.io/commit/3f43c45d074f1a690860fc46253c179c11e5de3b))
* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))
* **ql:** SELECT field lists at runtime (partial results) ([#1075](https://github.com/loopingz/webda.io/issues/1075)) ([fdbf962](https://github.com/loopingz/webda.io/commit/fdbf9620d72cff70725c24463f453bfe170bf473))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.1
    * @webda/ql bumped to 4.0.0-rc.1
    * @webda/runtime bumped to 4.0.0-rc.1
    * @webda/utils bumped to 4.0.0-rc.1
    * @webda/workout bumped to 4.0.0-rc.1
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/graphql-v4.0.0-beta.13...graphql-v4.0.0-beta.14) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.14
    * @webda/ql bumped to 4.0.0-beta.11
    * @webda/runtime bumped to 4.0.0-beta.14
    * @webda/utils bumped to 4.0.0-beta.13
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/graphql-v4.0.0-beta.12...graphql-v4.0.0-beta.13) (2026-11-04)


### Features

* **core:** feature flags on operations ([#766](https://github.com/loopingz/webda.io/issues/766)) ([#909](https://github.com/loopingz/webda.io/issues/909)) ([e016771](https://github.com/loopingz/webda.io/commit/e0167716ce45c6780c561578b2d92a1c7463316b))
* **core:** hand the caller context to getProtectedAttributes (per-caller field write rules) ([#1020](https://github.com/loopingz/webda.io/issues/1020)) ([8118f69](https://github.com/loopingz/webda.io/commit/8118f698a2730f207f8e6623a35480d00a37ab47))
* **core:** refuse to start when a [@webda](https://github.com/webda) package is loaded twice ([#965](https://github.com/loopingz/webda.io/issues/965)) ([b67f2d4](https://github.com/loopingz/webda.io/commit/b67f2d43192591f25e6c99a6fe575e64d3a519d2))
* **models:** add permission-aware polymorphic links ([#997](https://github.com/loopingz/webda.io/issues/997)) ([004562e](https://github.com/loopingz/webda.io/commit/004562e14b3bf47d61b29dcee5a430ae8082f4b5))


### Bug Fixes

* **cloudevents,graphql:** add CloudEvents receiver authentication and authorize GraphQL service events ([#1045](https://github.com/loopingz/webda.io/issues/1045)) ([0e14475](https://github.com/loopingz/webda.io/commit/0e144758240b012e49cd26512083bbca39bd893e))
* **core,graphql:** escape OpenAPI JSON in Swagger HTML and URLs in GraphiQL ([#1046](https://github.com/loopingz/webda.io/issues/1046)) ([11d1854](https://github.com/loopingz/webda.io/commit/11d18542ddc13a60e7aaf8e659e62ea68af254ac))
* **graphql:** enforce @Operation permissions, scopes, MFA, and authorizers on model CRUD ([#1030](https://github.com/loopingz/webda.io/issues/1030)) ([41159cf](https://github.com/loopingz/webda.io/commit/41159cfac871b04843f6f50829690ef6eead500b))
* **security:** address medium and low security review findings (AGY-018 to AGY-036) ([#1050](https://github.com/loopingz/webda.io/issues/1050)) ([8de0715](https://github.com/loopingz/webda.io/commit/8de0715354ba3dd7f6afbca406eb8269ab6d748c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/ql bumped to 4.0.0-beta.10
    * @webda/runtime bumped to 4.0.0-beta.13
    * @webda/utils bumped to 4.0.0-beta.12
    * @webda/workout bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/graphql-v4.0.0-beta.11...graphql-v4.0.0-beta.12) (2026-10-22)


### Features

* opt-in total count for paginated queries (Repository.count, REST/GraphQL total) ([#967](https://github.com/loopingz/webda.io/issues/967)) ([b43e6d1](https://github.com/loopingz/webda.io/commit/b43e6d18820773d24a8b754013dc4dec4c57e1c7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.12
    * @webda/ql bumped to 4.0.0-beta.9
    * @webda/runtime bumped to 4.0.0-beta.12
    * @webda/utils bumped to 4.0.0-beta.11
    * @webda/workout bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.12
    * @webda/test bumped to 4.0.0-beta.8

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/graphql-v4.0.0-beta.10...graphql-v4.0.0-beta.11) (2026-10-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.11
    * @webda/runtime bumped to 4.0.0-beta.11
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.11

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/graphql-v4.0.0-beta.9...graphql-v4.0.0-beta.10) (2026-10-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.10
    * @webda/runtime bumped to 4.0.0-beta.10
    * @webda/utils bumped to 4.0.0-beta.10
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.10

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/graphql-v4.0.0-beta.8...graphql-v4.0.0-beta.9) (2026-10-14)


### Features

* **sdk:** typed frontend SDK over REST, GraphQL, gRPC and offline ([#850](https://github.com/loopingz/webda.io/issues/850)) ([#885](https://github.com/loopingz/webda.io/issues/885)) ([4d68a6a](https://github.com/loopingz/webda.io/commit/4d68a6ade4e5a12c3a836979dd04f5184b172b72))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.9
    * @webda/ql bumped to 4.0.0-beta.8
    * @webda/runtime bumped to 4.0.0-beta.9
    * @webda/utils bumped to 4.0.0-beta.9
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.9

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/graphql-v4.0.0-beta.7...graphql-v4.0.0-beta.8) (2026-10-12)


### Bug Fixes

* beta runtime — Postgres client, Redirect Location, OpenAPI copy, REST query 400, GraphQL names, module paths ([#876](https://github.com/loopingz/webda.io/issues/876)) ([8e62b1f](https://github.com/loopingz/webda.io/commit/8e62b1f1f746d4002093ce17987f1a1325bb3de9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.8
    * @webda/ql bumped to 4.0.0-beta.7
    * @webda/runtime bumped to 4.0.0-beta.8
    * @webda/utils bumped to 4.0.0-beta.8
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.8
    * @webda/test bumped to 4.0.0-beta.7

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/graphql-v4.0.0-beta.6...graphql-v4.0.0-beta.7) (2026-10-11)


### ⚠ BREAKING CHANGES

* GraphQL now exposes every non-CRUD operation by default (opt out with exposeOperations: []); titled nested input types are renamed <title>Input; the Object scalar no longer JSON-parses string variables; duplicate GraphQL type/field names are startup errors; operations declaring grpc.streaming: "client" | "bidi" now receive an async iterable of messages instead of a collected array.

### Features

* **offline:** offline sync of models with conflict management (@webda/offline) ([#833](https://github.com/loopingz/webda.io/issues/833)) ([98df6ee](https://github.com/loopingz/webda.io/commit/98df6eeae0a17cdd984a6bc2c5a393543a58dcdf))
* streaming operations on gRPC, WebSocket and GraphQL ([#829](https://github.com/loopingz/webda.io/issues/829)) ([e67bfea](https://github.com/loopingz/webda.io/commit/e67bfea1984e32ad7172e486602cb532369e62f5))


### Bug Fixes

* **graphql:** serialize ISO string and timestamp values in Date scalar ([#840](https://github.com/loopingz/webda.io/issues/840)) ([a140203](https://github.com/loopingz/webda.io/commit/a1402035de07f42906365c92778d62c6a36914cc)), closes [#603](https://github.com/loopingz/webda.io/issues/603)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.7
    * @webda/runtime bumped to 4.0.0-beta.7
    * @webda/utils bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.7

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/graphql-v4.0.0-beta.5...graphql-v4.0.0-beta.6) (2026-10-09)


### ⚠ BREAKING CHANGES

* **ql:** DELETE, UPDATE, SELECT, SET and WHERE are reserved uppercase keywords; Query.type is required; parse().toString() prints the canonical query instead of the source tokens; the root parse rule is now `(statement | filterQuery) EOF` for code walking the ANTLR tree.

### Features

* **ql:** WebdaQL DELETE/UPDATE/SELECT statements, bulk deleteMany/updateMany, filter-only Query operations ([#818](https://github.com/loopingz/webda.io/issues/818)) ([add9503](https://github.com/loopingz/webda.io/commit/add95031aff982cd69a635c519b4ddaa6874ecbe))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.6
    * @webda/ql bumped to 4.0.0-beta.6
    * @webda/runtime bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.6

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/graphql-v4.0.0-beta.4...graphql-v4.0.0-beta.5) (2026-10-08)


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
    * @webda/runtime bumped to 4.0.0-beta.5
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.5

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/graphql-v4.0.0-beta.3...graphql-v4.0.0-beta.4) (2026-10-08)


### ⚠ BREAKING CHANGES

* **auth:** redesign authentication with @webda/auth ([#800](https://github.com/loopingz/webda.io/issues/800))

### Features

* **auth:** redesign authentication with @webda/auth ([#800](https://github.com/loopingz/webda.io/issues/800)) ([74dc5df](https://github.com/loopingz/webda.io/commit/74dc5df103bdf93cdab92b02ef966598e44e2735))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.4
    * @webda/runtime bumped to 4.0.0-beta.4
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.4

## [4.0.0-beta.3](https://github.com/loopingz/webda.io/compare/graphql-v4.0.0-beta.1...graphql-v4.0.0-beta.3) (2026-10-05)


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
* blog-system Binary/Binaries demo + e2e suite, with framework fixes ([#771](https://github.com/loopingz/webda.io/issues/771)) ([fe7e187](https://github.com/loopingz/webda.io/commit/fe7e18786744134fb29447a9f139689abbbd4950))
* build on TypeScript 7.1; delete @webda/ts-plugin and ts-patch ([0008e97](https://github.com/loopingz/webda.io/commit/0008e97919524d44528a8e3e89ee27cfaa2ee93b))
* **compiler:** generate schemas with @webda/content-mapper ([af3b7c5](https://github.com/loopingz/webda.io/commit/af3b7c5daa3ba239210be2af490850cde3460d84))
* **content-mapper:** TypeScript 7.1 content mapper package ([9b57565](https://github.com/loopingz/webda.io/commit/9b57565a467d83671559fa4e2411124a5ae51109))
* enhance debug panels ([#759](https://github.com/loopingz/webda.io/issues/759)) ([63e6e0c](https://github.com/loopingz/webda.io/commit/63e6e0c3bd7d72fb06b148c7344eb3021d186ae9))
* improve caching module ([08b2db5](https://github.com/loopingz/webda.io/commit/08b2db5d96cc4553d5ff2919cbf00287192b4ff6))
* move to node 22 ([21daf46](https://github.com/loopingz/webda.io/commit/21daf46c54d4e3912ad1b545e1ce89b9a6a84c35))
* move to pnpm and disable many modules for now ([ea953b7](https://github.com/loopingz/webda.io/commit/ea953b7faaa47d70bc8136b39e9a3d3336655214))
* remove expose for Store ([c8a36b1](https://github.com/loopingz/webda.io/commit/c8a36b19c81b830e9c03195388b402e53f987e6e))
* remove node 18 support ([44e7de2](https://github.com/loopingz/webda.io/commit/44e7de29fbc40df9cfb9a707f58bc08d421a3ac1))
* Repository typed events, consumer migration + API positioning (PR 2+3 of 3) ([#777](https://github.com/loopingz/webda.io/issues/777)) ([70b0a75](https://github.com/loopingz/webda.io/commit/70b0a755fbeb430297cc161777a41acc2f8db14b))
* WebdaQLString&lt;T&gt; branded type + ts-plugin compile-time validator ([#772](https://github.com/loopingz/webda.io/issues/772)) ([f0c14c1](https://github.com/loopingz/webda.io/commit/f0c14c1d5511b6f5e4f52633a23b3d2fe07b86c1))


### Bug Fixes

* compiler metadata, CLI commands, cron/async hooks and long-running command lifecycle ([#785](https://github.com/loopingz/webda.io/issues/785)) ([0515715](https://github.com/loopingz/webda.io/commit/05157157c9f52af3c8df720f6630053cd2dc8b98))
* **compiler:** make webdac code a working migration tool ([578ca7b](https://github.com/loopingz/webda.io/commit/578ca7b5243701a4ba1d9a9685c38b2f89ac27ed))
* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.3
    * @webda/ql bumped to 4.0.0-beta.3
    * @webda/runtime bumped to 4.0.0-beta.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.3

## [4.0.0-beta.1](https://github.com/loopingz/webda.io/compare/graphql-v3.8.6...graphql-v4.0.0-beta.1) (2024-08-14)


### Features

* separate WebdaQL module ([69beabb](https://github.com/loopingz/webda.io/commit/69beabb0d1715ab81636338509539ade89c07c6a))


### Miscellaneous Chores

* prepare version for 4.0 ([24e8e78](https://github.com/loopingz/webda.io/commit/24e8e789b8e4ac2364ac0d1669b115237ff4be6d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.16.0 to ^4.0.0-beta.1
    * @webda/runtime bumped from ^3.5.2 to ^4.0.0-beta.1
  * devDependencies
    * @webda/shell bumped from ^3.11.0 to ^4.0.0-beta.1

## [3.8.0](https://github.com/loopingz/webda.io/compare/graphql-v3.7.0...graphql-v3.8.0) (2024-01-16)


### Features

* add service client event option ([cf68e7f](https://github.com/loopingz/webda.io/commit/cf68e7fa59ec26fc4e49ff593a6de4f53ea029c4))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.12.0 to ^3.13.0
    * @webda/runtime bumped from ^3.2.0 to ^3.3.0
  * devDependencies
    * @webda/shell bumped from ^3.9.0 to ^3.9.1

## [3.7.0](https://github.com/loopingz/webda.io/compare/graphql-v3.6.2...graphql-v3.7.0) (2024-01-09)


### Features

* add Aggregation for subscriptions and event listener subscriptions ([8bca3ce](https://github.com/loopingz/webda.io/commit/8bca3cebd45e3d91355bf3d862abab93d3be14b4))
* add MergedEventIterator to compile multiple Iterator in one ([4b8e53e](https://github.com/loopingz/webda.io/commit/4b8e53e3295d85a45f3ab4cb654ccd6a0100d64b))
* add mutations on graphql ([fa3d647](https://github.com/loopingz/webda.io/commit/fa3d647eea8883ecf20bfd4d947f3f99ad05a0f3))
* add subscription system ([b4f625c](https://github.com/loopingz/webda.io/commit/b4f625c44a306f57c7cc44b3aae805b1e6537c52))
* implement filter on linked collection ([a08ef9b](https://github.com/loopingz/webda.io/commit/a08ef9bd8185803489b33fa170e50c919ffd082f))


### Bug Fixes

* date serializer ([2e66a6e](https://github.com/loopingz/webda.io/commit/2e66a6e0a514f7bd0972f01ede1752055c8eec73))
* dynamodb scan query splice bad result ([5c3d657](https://github.com/loopingz/webda.io/commit/5c3d6575191d481dedd2365407eb6fc47f223bd5))
* getMetrics ensure service name is included ([00881b7](https://github.com/loopingz/webda.io/commit/00881b7f08da6cabce4f617cf9a692db6a230af8))
* **graphql:** number 2^32 and maps type in models ([425b2c7](https://github.com/loopingz/webda.io/commit/425b2c7c89845c2dc36abb897ee482221a451749))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.11.2 to ^3.12.0
    * @webda/runtime bumped from ^3.1.5 to ^3.2.0
  * devDependencies
    * @webda/shell bumped from ^3.8.2 to ^3.9.0

## [3.6.0](https://github.com/loopingz/webda.io/compare/graphql-v3.5.0...graphql-v3.6.0) (2023-11-30)


### Features

* add ndjson streams and stream persistence for big MemoryStore ([d283948](https://github.com/loopingz/webda.io/commit/d2839481c4b8b28bf7c0f758a1ca2515517d960a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.10.0 to ^3.11.0
  * devDependencies
    * @webda/shell bumped from ^3.7.0 to ^3.8.0

## [3.5.0](https://github.com/loopingz/webda.io/compare/graphql-v3.4.4...graphql-v3.5.0) (2023-11-29)


### Features

* add a setModelStore to force model store ([5354f46](https://github.com/loopingz/webda.io/commit/5354f4686fd93f3e573d7b6209f3b38ffce06073))
* add action input validation and openapi definition ([fc0e28c](https://github.com/loopingz/webda.io/commit/fc0e28c30f3ca5866f4accad2ad8be0e2374d2b5))


### Bug Fixes

* graphql any[] type replaced by string[] ([c3ffe20](https://github.com/loopingz/webda.io/commit/c3ffe20a63c193b886345f7a4a73773f112fa747))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.9.1 to ^3.10.0
  * devDependencies
    * @webda/shell bumped from ^3.6.3 to ^3.7.0

## [3.4.0](https://github.com/loopingz/webda.io/compare/graphql-v3.3.2...graphql-v3.4.0) (2023-11-12)


### Features

* drop node16 as it is EOL ([a6b795a](https://github.com/loopingz/webda.io/commit/a6b795a76e5089a0cf81269c49e00131bc17c1a9))


### Bug Fixes

* **graphql:** prevent to fail if schema is unavailable ([6f84c00](https://github.com/loopingz/webda.io/commit/6f84c00308de8a3299688ad8243d1e7214f5b8b4))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.6.0 to ^3.7.0
  * devDependencies
    * @webda/shell bumped from ^3.4.0 to ^3.5.0

## [3.3.2](https://github.com/loopingz/webda.io/compare/graphql-v3.3.1...graphql-v3.3.2) (2023-10-07)


### Bug Fixes

* display help command ([3d0b790](https://github.com/loopingz/webda.io/commit/3d0b79090f1fc23e3d02a7e7b0c3ce023f85f586))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.5.0 to ^3.6.0
  * devDependencies
    * @webda/shell bumped from ^3.3.0 to ^3.4.0

## [3.3.1](https://github.com/loopingz/webda.io/compare/graphql-v3.3.0...graphql-v3.3.1) (2023-10-04)


### Bug Fixes

* default toLowerCase for k8s resources name ([aaa0d58](https://github.com/loopingz/webda.io/commit/aaa0d5844f12532d2eb3a5813968a730deb4d4d0))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.4.0 to ^3.5.0
  * devDependencies
    * @webda/shell bumped from ^3.2.1 to ^3.3.0

## [3.3.0](https://github.com/loopingz/webda.io/compare/graphql-v3.2.0...graphql-v3.3.0) (2023-09-07)


### Features

* add swagger-ui for dev ([a6adb77](https://github.com/loopingz/webda.io/commit/a6adb77fcfb38c6e6398d2404a9351d8871a0dc9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.3.0 to ^3.4.0
  * devDependencies
    * @webda/shell bumped from ^3.2.0 to ^3.2.1

## [3.2.0](https://github.com/loopingz/webda.io/compare/graphql-v3.1.5...graphql-v3.2.0) (2023-08-30)


### Features

* add graphiql in devmode or flag enable ([c87098f](https://github.com/loopingz/webda.io/commit/c87098fde1c04f0b4353ee92565d535cfd59a0de))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.2.2 to ^3.3.0
  * devDependencies
    * @webda/shell bumped from ^3.1.5 to ^3.2.0

## [3.1.1](https://github.com/loopingz/webda.io/compare/graphql-v3.1.0...graphql-v3.1.1) (2023-06-30)


### Bug Fixes

* add explicit dependencies declaration ([#411](https://github.com/loopingz/webda.io/issues/411)) ([4d8cbae](https://github.com/loopingz/webda.io/commit/4d8cbae4d6d31b62df98832591bc97ca77ae6a69))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.1.0 to ^3.1.1
  * devDependencies
    * @webda/shell bumped from ^3.1.0 to ^3.1.1

## [3.1.0](https://github.com/loopingz/webda.io/compare/graphql-v3.0.2...graphql-v3.1.0) (2023-06-30)


### Features

* add WS proxy system ([fdc394d](https://github.com/loopingz/webda.io/commit/fdc394de666d74e9130d29fb6d4ddd67b650430f))


### Bug Fixes

* @types/ws version ([f63b002](https://github.com/loopingz/webda.io/commit/f63b0025b72f96f4282fbd30232f02164134ed5e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped from ^3.0.2 to ^3.1.0
  * devDependencies
    * @webda/shell bumped from ^3.0.2 to ^3.1.0

# Change Log

All notable changes to this project will be documented in this file.
See [Conventional Commits](https://conventionalcommits.org) for commit guidelines.

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/core-v4.0.0-rc.2...core-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

* **fs,fail2ban,auth,core:** CaptchaService.minScore has no default and requires a score when set.
* **security:** website '*' no longer allows credentials; a regex: origin cannot use backreferences, lookaround nor word boundaries; OriginFilter and WebsiteOriginFilter are removed.
* **core:** keys set to undefined were ignored, they have to be left out.
* **core:** export an OpenAPI document that client generators accept ([#1398](https://github.com/loopingz/webda.io/issues/1398))
* **core:** await the listeners of the operation events and complete the audit entry ([#1394](https://github.com/loopingz/webda.io/issues/1394))
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **core,postgres,runtime:** `/ready` stays at 200 with `degraded: true` while the connection is lost, a NUL character is a 400, and each process has its own identifier in the cluster.
* **core,debug:** in YAML, the real secret replaces the encrypted text that the service used: the sessions end, and what was encrypted with the former text needs it. `webda package --config-only` needs `-o <file>` outside a terminal.
* **core,utils:** list the key files that the application needs in `keyFiles`. A YAML deployment is merged with the configuration, as in JSON: compare the result with `webda package --config-only -o <file>`.
* **auth,fail2ban:** with several instances, map both models to a store that they share. The failures counted before the upgrade are dropped.
* **core:** a large invalid input gets its first error only, and a validation that takes too long is a 503.
* **core,auth:** an application with several authorities and a name as `identityField` does not start without `authorities`. The alias `""` keeps the accounts already linked.
* **oauth:** a custom login page must honour `prompt=login`, and the other redirect schemes go in `registrationRedirectPatterns`.
* **auth:** the pages that link an account through the login url add `link=1`, and a certificate needs an existing user.
* **iam:** the instances must share their Registry, and the requests are refused after 5 minutes without the store of the policies.
* **runtime:** all the instances must share their keys and run this version: stop the ones of the earlier version first.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **core:** build the modules again and read the warnings of the start. An application without `webda.namespace` serves its own models, and no longer the ones of the framework.
* **serialize,core,kubernetes,workflow:** `KubeRunner` needs the right to create the Secrets and to delete the Jobs in their namespace.
* **core:** a client must send the real parent, not a placeholder. Declare the parent optional where an object may have none; the stored objects without their required parent are not found by the nested routes.
* **core:** a link to a missing or unreadable object is a 400: list the exceptions in `getUnverifiedLinks()`. Add `"additionalProperties": true` to a hand-written schema that accepts unknown properties.
* **workout,core:** a value of the logs may be a marker, the next lines of a message start with ` |`, and the log files have the mode `0600`: set `mode` when another account reads them.
* **oauth,auth:** `issuer` is required on the `OAuthServer`, and `redirect_uri` on the OAuth providers, outside a loopback host. List `webda-cli` in `clients` to keep the device flow of the command line.
* **core:** declare the package of each service in `dependencies`, and package the applications again. Two packages with the same type stop the start and the build.
* **auth,hawk,ql:** `field != value` no longer returns the objects without the field: add `OR field IS NULL`. `User` has two more attributes, `getApiKey()` loses its cache parameter and `checkNonce()` returns a promise.
* **mailer:** build the precompiled templates again, name the props that hold HTML in `UnescapedProps`, and copy a remote stylesheet into the templates folder.
* **core:** a page that opened such a URL in a tab or a frame gets a download, and an upload without a valid content type is a 400.
* **core,graphql,grpc,mcp:** a client with an access token must renew it and connect again. The authorizers are called again during a stream, with `renewal: true`, and a cleanup after the end of a session uses `runAsSystem`.
* **core,grpc:** a message that is refused ends the input with a client error, after the messages before it.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **auth,core:** the earlier versions cannot check a scrypt hash: start with `hashing: { "algorithm": "bcrypt" }` to be able to go back. A login older than `reauthMaxAge` gets `REAUTHENTICATION_REQUIRED`, and `User.email` is read-only for the clients.
* **grpc,aws,core:** an HTTP API or a function URL needs the payload format 1.0, an unknown Lambda event fails the invocation, and a unary gRPC call without a message is `UNIMPLEMENTED`.
* **stores:** a query without `LIMIT` returns 1,000 objects at most, an empty page is not always the last one, and a client query beyond the limits is a 400. The subclasses of `SQLRepository` and the SQL dialects have new signatures.
* **core,graphql:** `Session.login()` clears `session.roles`: write your own values after the login. A user model that overrides `getRoles()` decides.
* **core:** stop every instance of the previous version before starting this one: it cannot read what this one writes. The `local` and `password` encrypters refuse their former format until `webda config encrypt --upgrade`.
* **oci,oauth,gcp:** a registry with a private address needs `allowedRegistryNetworks`, an attribute holds 100 binaries unless `maxBinaries` is raised, and a client that uploads directly to Google Cloud Storage calls `complete`.
* **core:** `RevokedAccess` needs a store that every instance shares, and a logout that cannot be recorded is a 5xx. `jwt.expiresIn` of the session manager is no longer read.
* **core:** `Ident.normalizeEmail()` throws `INVALID_EMAIL` for anything else, and `Webda/Mailer` reads each string as one mailbox: give an array for several.
* **core:** an application framed by another site must change `X-Frame-Options`, and a stream silent for 5 minutes needs a heartbeat or a higher `connectionTimeout`.
* **core,offline,iam:** correct the unknown entries of `models`, after moving their objects from the default store. A markdown text over 262,144 characters is refused unless `maxMarkdownLength` is raised.
* **core,models:** an application whose persistence file cannot be read no longer starts, and the file is left as it is.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **grpc,core:** behind a proxy, set `trustedProxies` on the `HttpServer`: its anonymous callers share the limits of one address otherwise, and forwarded metadata is refused.
* **ql:** `LIKE` matches the whole value everywhere: write `'%adm%'` for a part of it, in the permission queries too. `ComparisonExpression.likeToRegex()` is replaced by `WebdaQL.likeMatch()`.
* **core,aws,azure:** declare the proxies in `trustedProxies`, also in front of an `h2c` port and of the Lambda and Azure servers. These two answer 413 above `requestLimit`, 10 MB by default.
* **core:** schedule `webda crypto reencrypt` once per rotation period, or set `retireWithoutReencryption`. A token or a session that lives longer than `keyLifespan` needs a higher value.
* **core:** the `handler` label is a route template, not a URL, and a scraper with a public address is refused until its network is in `allowedSubnets`.
* **core:** a state-changing request whose `Origin` is not the API's own nor an allowed one is refused with 403 whatever the session, unless it only carries a Bearer token or a Hawk signature. `csrfOrigins` takes exact origins, not regular expressions.
* **runtime:** ProxyService answers 400 to a path with a `.` or `..` segment instead of resolving it.
* **core:** the API contracts of a model that declares the return type of its `toDTO()` or `toJSON()` follow it.
* **core:** a rule that names an operation that is not registered stops the start of the application.
* **core:** refuse a request whose body cannot be read ([#1309](https://github.com/loopingz/webda.io/issues/1309))
* **graphql:** authorize a subscription and a list query like their operation ([#1313](https://github.com/loopingz/webda.io/issues/1313))
* **core:** stop serving the operations a transport excludes ([#1312](https://github.com/loopingz/webda.io/issues/1312))
* **core:** a script passing an option or a positional that the command does not declare now fails instead of running without it.
* **core:** authorize an operation before reading its input ([#1311](https://github.com/loopingz/webda.io/issues/1311))
* **core:** a script passing an option or a positional that the command does not declare now fails instead of running without it.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* the `_` attributes of the framework models (`_user`, `_avatar`...) leave their Input schema and the `__` ones (`__profile`, `__data`...) their Input and Output schemas. The generated contracts (OpenAPI, gRPC) change accordingly.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* [@server](https://github.com/server)Only attributes, and annotations for the _ and __ prefixes ([#1261](https://github.com/loopingz/webda.io/issues/1261)) ([2101538](https://github.com/loopingz/webda.io/commit/2101538b1dbd599efea00c9ff49d6f0b1a0aa287))
* **core:** accept regular expressions in csrfOrigins and website ([#1410](https://github.com/loopingz/webda.io/issues/1410)) ([2e9cbac](https://github.com/loopingz/webda.io/commit/2e9cbac37d5fd9f469e27e28c731eeb2af108a9e))
* **core:** add BootCache cold-boot precomputation and parallel section loading ([#1429](https://github.com/loopingz/webda.io/issues/1429)) ([56e87b0](https://github.com/loopingz/webda.io/commit/56e87b0c4a9845d407a0beacc36a7e2a6e4fc8b6))
* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** await the listeners of the operation events and complete the audit entry ([#1394](https://github.com/loopingz/webda.io/issues/1394)) ([464dc9e](https://github.com/loopingz/webda.io/commit/464dc9e959b590229f53211da724d68a0c3689f4))
* **core:** export an OpenAPI document that client generators accept ([#1398](https://github.com/loopingz/webda.io/issues/1398)) ([cd4ecaa](https://github.com/loopingz/webda.io/commit/cd4ecaa36846bd8cdb402bf80b03b6b16864ce8a))
* **core:** keep models and operations out of the domain with @Restrict ([#1276](https://github.com/loopingz/webda.io/issues/1276)) ([c8bbd7b](https://github.com/loopingz/webda.io/commit/c8bbd7b6d0b87225493089925b001d7fe4ecd277))
* **core:** keep the ModelsMapped attributes with the Mapper service ([#1407](https://github.com/loopingz/webda.io/issues/1407)) ([98ecc7c](https://github.com/loopingz/webda.io/commit/98ecc7c0dce48ecf1caa736ecc0f4b5f5ddaf19b)), refs [#1257](https://github.com/loopingz/webda.io/issues/1257)
* **core:** profile the requests that ask for it ([#1397](https://github.com/loopingz/webda.io/issues/1397)) ([081d9a8](https://github.com/loopingz/webda.io/commit/081d9a822cce2fce18878fd663aa7b69b66f83b1))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **core:** warn about the parameters of a service that its schema refuses ([#1395](https://github.com/loopingz/webda.io/issues/1395)) ([8b6e92d](https://github.com/loopingz/webda.io/commit/8b6e92d2e19167498980c8b8b6b516a59833527f))
* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
* **models:** add getOrNull() to references and links ([#1267](https://github.com/loopingz/webda.io/issues/1267)) ([feeb53d](https://github.com/loopingz/webda.io/commit/feeb53dccc01b4a888aa45c9d59437315e68e1e7)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* **models:** toDTOAsync() for a public form that reads other objects ([#1408](https://github.com/loopingz/webda.io/issues/1408)) ([d2fa8ca](https://github.com/loopingz/webda.io/commit/d2fa8cac242d68e4bf0ed63fb063451fff55b147))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* **sdk:** upload and download the files of the binary attributes ([#1396](https://github.com/loopingz/webda.io/issues/1396)) ([db786f9](https://github.com/loopingz/webda.io/commit/db786f940465dc073007ba3124e3383e6b669606))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))
* **workout,core:** remove credentials and personal data from the logs ([#1338](https://github.com/loopingz/webda.io/issues/1338)) ([6c7f53b](https://github.com/loopingz/webda.io/commit/6c7f53b0030dd73aaa493db8562fbcf1067c6ad4))


### Bug Fixes

* **amqp,async:** safe reconnection, dead-letter queues and schedulers that launch once ([#1414](https://github.com/loopingz/webda.io/issues/1414)) ([01d5b5c](https://github.com/loopingz/webda.io/commit/01d5b5ca63261ec82f7703dc3c355aecc44940fb))
* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **auth,core:** an email address belongs to who proved it, and a login flood no longer locks its owner out ([#1353](https://github.com/loopingz/webda.io/issues/1353)) ([62287f0](https://github.com/loopingz/webda.io/commit/62287f0cb5e4a4afc2ca44e297ae1bb23d10b930))
* **auth,fail2ban:** count the failed logins of all the instances together ([#1379](https://github.com/loopingz/webda.io/issues/1379)) ([bb62c0a](https://github.com/loopingz/webda.io/commit/bb62c0ad96e35f78ef5c61daa715a35ddea36e56))
* **auth,hawk,ql:** harden the second factor, the Hawk signatures and the comparisons of absent values ([#1333](https://github.com/loopingz/webda.io/issues/1333)) ([ce1fe48](https://github.com/loopingz/webda.io/commit/ce1fe48d89d3bb8b95b31f09097a1f790b4064dc))
* **auth:** keep the refresh token family out of the authentication responses ([#1263](https://github.com/loopingz/webda.io/issues/1263)) ([bc08213](https://github.com/loopingz/webda.io/commit/bc082137c5ecfe0f767ad77a07ff4d99b0fba3d6)), refs [#1102](https://github.com/loopingz/webda.io/issues/1102)
* **auth:** link an account only on request and refuse the deleted users ([#1373](https://github.com/loopingz/webda.io/issues/1373)) ([521d15f](https://github.com/loopingz/webda.io/commit/521d15f4e1210e76998b6c7de46d4cb07038fe20))
* **aws,offline,models,kubernetes,valkey:** DynamoDB indexes that lose no item, a bounded change log, key page tokens ([#1439](https://github.com/loopingz/webda.io/issues/1439)) ([f60cf7a](https://github.com/loopingz/webda.io/commit/f60cf7a39dba421fa15b098780feebd2399b6716))
* **compiler:** refuse the permissionQuery option of an operation ([f5c3417](https://github.com/loopingz/webda.io/commit/f5c34172eeb230d802c5a5e4e1a6e817fd7c3b5a))
* **core,auth:** tie a client certificate to its authority and refuse the revoked ones ([#1375](https://github.com/loopingz/webda.io/issues/1375)) ([dcdc77a](https://github.com/loopingz/webda.io/commit/dcdc77ac73fdb8c33be6e95ed2859f721ad78a6e))
* **core,aws,azure:** take the origin of a request from its connection or its platform ([#1341](https://github.com/loopingz/webda.io/issues/1341)) ([cc129f4](https://github.com/loopingz/webda.io/commit/cc129f41448b983b425f116e672313dcf93821b8))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,content-mapper:** retry a refused configuration, scope nested calls, bound stop and resolve relations by symbol ([#1438](https://github.com/loopingz/webda.io/issues/1438)) ([56aa031](https://github.com/loopingz/webda.io/commit/56aa0319a3b4db396f7f61c0a14747c3fb0b4316))
* **core,debug:** mask the secrets, decrypt the YAML ones and debug on this machine only ([#1381](https://github.com/loopingz/webda.io/issues/1381)) ([c58ea93](https://github.com/loopingz/webda.io/commit/c58ea936eb4c034d8d883f7144534b5830e0029a))
* **core,gcp,fs,async,amqp:** consumers and crons finish their work on stop, atomic FileQueue locks, Pub/Sub errors ([#1443](https://github.com/loopingz/webda.io/issues/1443)) ([34fc763](https://github.com/loopingz/webda.io/commit/34fc7639b4db2d688a9a44750b5282d6d2ea4c2c))
* **core,graphql,grpc,mcp:** end the open connections with their session ([#1366](https://github.com/loopingz/webda.io/issues/1366)) ([c7aeff0](https://github.com/loopingz/webda.io/commit/c7aeff04572564e8375631aafa4a3e5e68a55ef9))
* **core,graphql,mcp:** one pipeline for queries, subscriptions and nested calls, with output validation in the tests ([#1425](https://github.com/loopingz/webda.io/issues/1425)) ([7f448a3](https://github.com/loopingz/webda.io/commit/7f448a3d6817aef2a1c017141d06135217abe6fa))
* **core,graphql:** keep the roles of a session in step with its user ([#1349](https://github.com/loopingz/webda.io/issues/1349)) ([1565347](https://github.com/loopingz/webda.io/commit/156534755567f4aa9b21bd4b445969685f6147ec))
* **core,graphql:** keep the server running when a WebSocket connection breaks ([#1343](https://github.com/loopingz/webda.io/issues/1343)) ([e373df9](https://github.com/loopingz/webda.io/commit/e373df944897382d926c0e3e4e7e5d836828cbc1))
* **core,grpc:** sanitize the messages of a streamed input ([#1362](https://github.com/loopingz/webda.io/issues/1362)) ([6f89833](https://github.com/loopingz/webda.io/commit/6f8983339878ee104872499f927ef92a971d99ca))
* **core,kubernetes:** lead crons and migrations with a named lease on a replica that runs them ([#1421](https://github.com/loopingz/webda.io/issues/1421)) ([524a816](https://github.com/loopingz/webda.io/commit/524a8160eef9cc7ec20f3a0453f325b62b68ccbc))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,models:** refuse ambiguous primary keys and unreadable persistence files ([#1359](https://github.com/loopingz/webda.io/issues/1359)) ([c93c737](https://github.com/loopingz/webda.io/commit/c93c737a4089b8d1bd6e7ec1c83e2139d17b1f2b))
* **core,offline,graphql,async:** one authorization per WebSocket call, sync keeps the error of an authorizer ([#1442](https://github.com/loopingz/webda.io/issues/1442)) ([74f90a6](https://github.com/loopingz/webda.io/commit/74f90a618aea7f662d33636dc81b99d146fa297a))
* **core,offline,iam:** report silent misconfigurations, bound the parsing of markdown, and keep offline changes ([#1360](https://github.com/loopingz/webda.io/issues/1360)) ([ea45ea8](https://github.com/loopingz/webda.io/commit/ea45ea84b8e8d5e9e750676f029d6fea43231097))
* **core,postgres,runtime:** recover each instance after a lost connection ([#1382](https://github.com/loopingz/webda.io/issues/1382)) ([dd0338d](https://github.com/loopingz/webda.io/commit/dd0338d6b3a513aa89a3214434f392f1e83a568b))
* **core,tests:** two races behind flaky tests, and tests that depended on the speed of the machine ([#1450](https://github.com/loopingz/webda.io/issues/1450)) ([259a86c](https://github.com/loopingz/webda.io/commit/259a86cd0f055419ef9951079617ef9b283fffa2))
* **core,utils:** keep the key files out of a package and read YAML like JSON ([#1380](https://github.com/loopingz/webda.io/issues/1380)) ([66f46fb](https://github.com/loopingz/webda.io/commit/66f46fb5442f73727fa644104c7a82b6d9b7a906))
* **core,workflow,gcp,amqp,async:** default services with a boot cache, one stop contract for consumers ([#1446](https://github.com/loopingz/webda.io/issues/1446)) ([5856b75](https://github.com/loopingz/webda.io/commit/5856b75cae68692b8a5fc591531a4a60b1d50866))
* **core,workflow,graphql:** apply a rolled-back configuration, wait for the stop time a service declares, refuse actions without input schema ([#1440](https://github.com/loopingz/webda.io/issues/1440)) ([5819cc7](https://github.com/loopingz/webda.io/commit/5819cc7df53835985fd0afc353c96008e75d73ec))
* **core:** accept an email only when it is exactly one address ([#1324](https://github.com/loopingz/webda.io/issues/1324)) ([30bdcec](https://github.com/loopingz/webda.io/commit/30bdcecbb5441f4050fb682c99256133f60c35e5))
* **core:** accept behavior attributes whose name does not start with a letter ([#1270](https://github.com/loopingz/webda.io/issues/1270)) ([d4d3cc7](https://github.com/loopingz/webda.io/commit/d4d3cc79dfd3043eb564bc8efab76c6b4d6a8a8a)), refs [#1254](https://github.com/loopingz/webda.io/issues/1254)
* **core:** answer malformed requests with 400, send security headers and bound the connections ([#1319](https://github.com/loopingz/webda.io/issues/1319)) ([1ebb077](https://github.com/loopingz/webda.io/commit/1ebb07743b1c5721e1db9bf4aca4c83cda4c41cc))
* **core:** apply every exclusion and every permission rule of a model ([#1361](https://github.com/loopingz/webda.io/issues/1361)) ([98d4bf9](https://github.com/loopingz/webda.io/commit/98d4bf98a6b551303eed76c2d00f118509053f1f))
* **core:** apply the access options of a model action ([#1295](https://github.com/loopingz/webda.io/issues/1295)) ([f2bfee6](https://github.com/loopingz/webda.io/commit/f2bfee6c7e609e903514f5d950f4803b4698e86d))
* **core:** ask the operation authorizers for streamed input ([#1287](https://github.com/loopingz/webda.io/issues/1287)) ([86efadf](https://github.com/loopingz/webda.io/commit/86efadf992fa7957555a1bfe364f5611dc4386c5))
* **core:** authorize an operation before reading its input ([#1311](https://github.com/loopingz/webda.io/issues/1311)) ([4ef99e9](https://github.com/loopingz/webda.io/commit/4ef99e966d70f42f0c176978cc243f68fc261257))
* **core:** check an operation in the context of its caller ([#1285](https://github.com/loopingz/webda.io/issues/1285)) ([166091c](https://github.com/loopingz/webda.io/commit/166091cf7a6c15626621ecb358b633540b0b0e59))
* **core:** check links, unknown properties and dry runs like the real call ([#1344](https://github.com/loopingz/webda.io/issues/1344)) ([f93b003](https://github.com/loopingz/webda.io/commit/f93b0039925e39b8df7a8774febdbe74b5be0703))
* **core:** check the origin of every request that can use ambient credentials ([#1329](https://github.com/loopingz/webda.io/issues/1329)) ([a6b5ec2](https://github.com/loopingz/webda.io/commit/a6b5ec21b5ff1f36436ac00c736675813670431a))
* **core:** copy the key of a link in a ModelsMapped item ([#1411](https://github.com/loopingz/webda.io/issues/1411)) ([2040078](https://github.com/loopingz/webda.io/commit/2040078c95ea033f9ec1fc316c2d6e40a2a70a73))
* **core:** default CryptoService autoCreate and autoRotate when declared ([#1247](https://github.com/loopingz/webda.io/issues/1247)) ([5341b66](https://github.com/loopingz/webda.io/commit/5341b66a7a63b2773ca5f9f8f09387233a937f0f))
* **core:** detect a refresh token reused in the millisecond of its rotation ([#1326](https://github.com/loopingz/webda.io/issues/1326)) ([2f86b0a](https://github.com/loopingz/webda.io/commit/2f86b0ae6c7ec964177775e42c03fbf9fc997c82))
* **core:** do not report a parameter with a default as missing ([#1404](https://github.com/loopingz/webda.io/issues/1404)) ([23860b1](https://github.com/loopingz/webda.io/commit/23860b19c430f173f12114c63f80640c1efc720f)), refs [#1165](https://github.com/loopingz/webda.io/issues/1165)
* **core:** drop the keys shadowing an Object.prototype member from client input ([#1266](https://github.com/loopingz/webda.io/issues/1266)) ([d8f0d67](https://github.com/loopingz/webda.io/commit/d8f0d67eca55e02c0ad94ef8e61b207a2df8b0ef))
* **core:** dry run, parameters, configuration, mapper and operations behave the same in every path ([#1417](https://github.com/loopingz/webda.io/issues/1417)) ([570e567](https://github.com/loopingz/webda.io/commit/570e567b675a2aed2536b48ff0a7fce9330bd985))
* **core:** expire the cookie sessions on the server and end them at logout ([#1328](https://github.com/loopingz/webda.io/issues/1328)) ([a55b995](https://github.com/loopingz/webda.io/commit/a55b9952bedb3534894536750c426ba35c15d11e))
* **core:** find an object only under the parents of its nested route, require the parent ([#1327](https://github.com/loopingz/webda.io/issues/1327)) ([79ea4ce](https://github.com/loopingz/webda.io/commit/79ea4ce4f432263340398e2fa3f134c82f3d0970))
* **core:** keep the results of @SessionCache with a session stored on the server ([#1401](https://github.com/loopingz/webda.io/issues/1401)) ([b57d9bf](https://github.com/loopingz/webda.io/commit/b57d9bf9a47ebbfe0175b5c1c2f4e5f03940d9fe)), refs [#1108](https://github.com/loopingz/webda.io/issues/1108)
* **core:** label the request metrics with the route template and serve them to private networks ([#1316](https://github.com/loopingz/webda.io/issues/1316)) ([ffbb130](https://github.com/loopingz/webda.io/commit/ffbb130f332d308b15a43eee145a19a49d33e133))
* **core:** limit a client query to the attributes the model returns ([#1307](https://github.com/loopingz/webda.io/issues/1307)) ([17e6eb6](https://github.com/loopingz/webda.io/commit/17e6eb663ce47a9c6c0f97e75c290a40435deef3))
* **core:** limit the time and the memory of an input validation ([#1378](https://github.com/loopingz/webda.io/issues/1378)) ([7278a83](https://github.com/loopingz/webda.io/commit/7278a83ef9e8646a25ae7a328e16a26b9907ea9d))
* **core:** load only the modules of the declared dependencies ([#1336](https://github.com/loopingz/webda.io/issues/1336)) ([2b04bec](https://github.com/loopingz/webda.io/commit/2b04bec7ca38be02b3a2bf16c107b0ef3fc45797))
* **core:** mask the secrets that are an argument of an operation ([#1448](https://github.com/loopingz/webda.io/issues/1448)) ([3c07040](https://github.com/loopingz/webda.io/commit/3c070404a4690f5280d1648b4d31856665d9d699))
* **core:** pass the parameters of an operation command to its operation ([#1302](https://github.com/loopingz/webda.io/issues/1302)) ([b571176](https://github.com/loopingz/webda.io/commit/b57117619543f7c838a78307b35931ea75d12751))
* **core:** read a request body in time proportional to its size ([#1310](https://github.com/loopingz/webda.io/issues/1310)) ([e5fedac](https://github.com/loopingz/webda.io/commit/e5fedac266df1fa5ec5eafc4abc41c5b0a3dab96))
* **core:** refuse a request whose body cannot be read ([#1309](https://github.com/loopingz/webda.io/issues/1309)) ([ded409f](https://github.com/loopingz/webda.io/commit/ded409f55fe5cc6756c37f80f296c23b93ebd5bf))
* **core:** refuse the arguments the command line does not know ([#1301](https://github.com/loopingz/webda.io/issues/1301)) ([b197893](https://github.com/loopingz/webda.io/commit/b197893889b195e049fab82ba02a6bae0ea48d40))
* **core:** refuse to register an operation with a permissionQuery ([0654b0c](https://github.com/loopingz/webda.io/commit/0654b0c26dd7be1b6be4c88723a3138f1b1b53fb))
* **core:** refuse to start on a rule that names no operation ([#1314](https://github.com/loopingz/webda.io/issues/1314)) ([eb15a47](https://github.com/loopingz/webda.io/commit/eb15a470e064f161a5010a24857629bb7c85c374))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** resolve the context client IP through the trusted proxies ([#1245](https://github.com/loopingz/webda.io/issues/1245)) ([8d5a306](https://github.com/loopingz/webda.io/commit/8d5a306dcb1072e35c91d5869aad712ff2208134))
* **core:** rotate the CryptoService keys and end their lifespan ([#1325](https://github.com/loopingz/webda.io/issues/1325)) ([cfaba54](https://github.com/loopingz/webda.io/commit/cfaba5490ef3056866acf3be729a311ca528d2f5))
* **core:** send the DTO of a model wherever it is in a result ([7d0c536](https://github.com/loopingz/webda.io/commit/7d0c536d7d01b5f98c8e5a0f6051d6fec7f1a039))
* **core:** send the public form of an object that appears twice in a result ([65ea105](https://github.com/loopingz/webda.io/commit/65ea1059e5f2f362c5cc0e47f1e9a3eb5d56f19f))
* **core:** separate the uses of the CryptoService keys and protect the stored ones ([#1345](https://github.com/loopingz/webda.io/issues/1345)) ([df8a2c1](https://github.com/loopingz/webda.io/commit/df8a2c1cfecf369ff3179fceda9ab01c0196d61f))
* **core:** serve the binaries streamed by the framework as downloads ([#1323](https://github.com/loopingz/webda.io/issues/1323)) ([510555a](https://github.com/loopingz/webda.io/commit/510555a9b8055cce1075bbf1d56e5f1b31225514))
* **core:** stop serving the operations a transport excludes ([#1312](https://github.com/loopingz/webda.io/issues/1312)) ([54feba9](https://github.com/loopingz/webda.io/commit/54feba95ad33bbfe4bf3a2421e8865c92a5130cb))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **fs,fail2ban,auth,core:** binary folders, CAPTCHA scores and one SMS per challenge ([#1431](https://github.com/loopingz/webda.io/issues/1431)) ([57aba55](https://github.com/loopingz/webda.io/commit/57aba553dd6801194b9974defc733cd70300b0ee))
* **fs:** validate the binary hash before building a storage path ([#1318](https://github.com/loopingz/webda.io/issues/1318)) ([816b2dc](https://github.com/loopingz/webda.io/commit/816b2dc3975fb3aece9e125a5c58b6a45b57bbc3))
* **gcp,async,amqp,fs,core:** give failed messages back, relaunch stuck actions, check dead-letter queues ([#1434](https://github.com/loopingz/webda.io/issues/1434)) ([635bc66](https://github.com/loopingz/webda.io/commit/635bc661c2f28376e97bce0508e50cc4d6fc2e07))
* **gcp,azure,fs:** never remove a content another object is attaching ([#1339](https://github.com/loopingz/webda.io/issues/1339)) ([1380201](https://github.com/loopingz/webda.io/commit/1380201503e3f6602184489d70f0871157f6f640))
* **graphql:** authorize a subscription and a list query like their operation ([#1313](https://github.com/loopingz/webda.io/issues/1313)) ([6e2861c](https://github.com/loopingz/webda.io/commit/6e2861c6f6d6d8da0f5465589a30de11fd8ab43c))
* **graphql:** read through the model operations, with a cross-transport parity test ([#1413](https://github.com/loopingz/webda.io/issues/1413)) ([fc71b1a](https://github.com/loopingz/webda.io/commit/fc71b1a8c04c91b3b55ff9f3c71e9ef37620760d))
* **grpc,aws,core:** never take an interrupted input or an unknown event for a normal request ([#1357](https://github.com/loopingz/webda.io/issues/1357)) ([9c79cc0](https://github.com/loopingz/webda.io/commit/9c79cc0a045fff4f1b2617eedd9503de537805c6))
* **grpc,core:** end the calls that wait forever and share the service between its clients ([#1347](https://github.com/loopingz/webda.io/issues/1347)) ([8a88cbe](https://github.com/loopingz/webda.io/commit/8a88cbe1d3054e630a9279ff1c54174b6f5da98f))
* **iam:** apply a policy change on every instance within seconds ([#1371](https://github.com/loopingz/webda.io/issues/1371)) ([a6a6543](https://github.com/loopingz/webda.io/commit/a6a654347fe23ee698aefb622e0d2d2fbe17b79a))
* **mailer:** escape precompiled mail placeholders and inline only local stylesheets ([#1331](https://github.com/loopingz/webda.io/issues/1331)) ([a82dcd3](https://github.com/loopingz/webda.io/commit/a82dcd34a8ea9d97d639ad315aa1b505b5e40ef9))
* **mcp:** limit the calls and the unread answers of one caller ([#1377](https://github.com/loopingz/webda.io/issues/1377)) ([89c6cc3](https://github.com/loopingz/webda.io/commit/89c6cc33ae6a5cf4b6153a9aa977f68a89aad838))
* **models,azure,kubernetes,aws,offline:** writes without condition retry until stored, Cosmos ties by key, a budget for the replay lookup ([#1444](https://github.com/loopingz/webda.io/issues/1444)) ([abe5a67](https://github.com/loopingz/webda.io/commit/abe5a67d68abc41406e7a659897d05b07e461e8c))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **models,core,content-mapper:** constructors, relations and toDTO without a cast, private attributes server-only ([#1433](https://github.com/loopingz/webda.io/issues/1433)) ([76aa1a8](https://github.com/loopingz/webda.io/commit/76aa1a89defac8e283f940bf0a3d951c04b5c1bb))
* **models,core:** let correct application code compile without a cast ([#1419](https://github.com/loopingz/webda.io/issues/1419)) ([d51cda5](https://github.com/loopingz/webda.io/commit/d51cda5f21c217bb5afae2ef3e9146e8e8830f99))
* **models:** convert a model to its public form whatever its toDTO() returns ([24aba17](https://github.com/loopingz/webda.io/commit/24aba17a0c65f788b48e95657af6200cb04f821f))
* **oauth,auth:** take the public urls from the configuration and narrow the device flow ([#1337](https://github.com/loopingz/webda.io/issues/1337)) ([8033922](https://github.com/loopingz/webda.io/commit/80339220e53b78a275d010e48f5381fa3f834d12))
* **oauth:** honour the requests for a new login and check the unknown clients ([#1376](https://github.com/loopingz/webda.io/issues/1376)) ([45e9d36](https://github.com/loopingz/webda.io/commit/45e9d36f4be90221fd737bcd69a7dc976863f49d))
* **oci,oauth,gcp:** guard the requests to addresses the application did not choose ([#1332](https://github.com/loopingz/webda.io/issues/1332)) ([bc50d1f](https://github.com/loopingz/webda.io/commit/bc50d1fad0b63508e8fa6064818dace06d5d29f4))
* **offline,core:** a banned sync client keeps its changes and waits, Sync.Watch refused as a call ([#1447](https://github.com/loopingz/webda.io/issues/1447)) ([c506830](https://github.com/loopingz/webda.io/commit/c506830f284a1a0019cce57031c6f6f5d98ad1be))
* **offline,graphql,mcp,core:** sync applies the rules of the model operations, one authorization per subscription ([#1437](https://github.com/loopingz/webda.io/issues/1437)) ([fd15015](https://github.com/loopingz/webda.io/commit/fd150159dbda36b3d9c45219316887ecec49319d))
* **ql:** match LIKE in linear time and bound the work of a query ([#1346](https://github.com/loopingz/webda.io/issues/1346)) ([d0ce7d7](https://github.com/loopingz/webda.io/commit/d0ce7d7d7ead707d82f916d4f288c41bd91c2a95))
* review findings before rc3 (operation results, configuration, dry run, AMQP, scheduler, masking, Hawk, docs) ([#1409](https://github.com/loopingz/webda.io/issues/1409)) ([a31391b](https://github.com/loopingz/webda.io/commit/a31391bcfe61d648f791ad9c49fdaf2f2782265c))
* **runtime:** keep proxied requests under the backend path and frame them safely ([#1317](https://github.com/loopingz/webda.io/issues/1317)) ([89aa275](https://github.com/loopingz/webda.io/commit/89aa27513c4f20bd31c1aaa63fe7cc0d526adac4))
* **runtime:** sign the messages between the instances of a cluster ([#1368](https://github.com/loopingz/webda.io/issues/1368)) ([621c4c3](https://github.com/loopingz/webda.io/commit/621c4c3da2dbf84f6f3ef40dff9f92e55072b725))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))
* **security:** safe patterns, credentialed CORS, upload limits and the other review findings ([#1418](https://github.com/loopingz/webda.io/issues/1418)) ([787c604](https://github.com/loopingz/webda.io/commit/787c604c27041dcd0cb8441341810360c0b692a7))
* **serialize,core,kubernetes,workflow:** read messages and stored objects as data only ([#1356](https://github.com/loopingz/webda.io/issues/1356)) ([9addd13](https://github.com/loopingz/webda.io/commit/9addd138420ecceca207d83d433a95fdae830e21))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** bound the work of a client query, and never skip an object between pages ([#1354](https://github.com/loopingz/webda.io/issues/1354)) ([968cc39](https://github.com/loopingz/webda.io/commit/968cc39731fa4130bba02d4125b28fbf5ba66944))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))
* **utils,hawk,core,aws,gcp:** bound pattern matching, endpoints, password length and protected list items ([#1436](https://github.com/loopingz/webda.io/issues/1436)) ([bc70331](https://github.com/loopingz/webda.io/commit/bc70331a125e021f0fc44cd5ba56282468faba1b))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-rc.3
    * @webda/decorators bumped to 4.0.0-rc.2
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/content-mapper bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
  * peerDependencies
    * @webda/test bumped to 4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/core-v4.0.0-rc.1...core-v4.0.0-rc.2) (2026-12-12)


### Features

* **core:** add operationNaming option (mixed/singular/plural) to DomainService ([efa3857](https://github.com/loopingz/webda.io/commit/efa3857c64ae97808b6b560e753d11c79855fa23))
* **core:** apply relation delete policies with RelationIntegrity ([#1131](https://github.com/loopingz/webda.io/issues/1131)) ([7769898](https://github.com/loopingz/webda.io/commit/776989885c8ec9be7d24805d853db088b109de21)), closes [#1111](https://github.com/loopingz/webda.io/issues/1111)
* **core:** debug mode for webda debug, fixed when the Core is created ([#1230](https://github.com/loopingz/webda.io/issues/1230)) ([237040e](https://github.com/loopingz/webda.io/commit/237040ef0b3b0aae45613051d02cbcb7c70189d2))
* **core:** let [@sanitize](https://github.com/sanitize) cover a free-form attribute; read the keyword next to a $ref ([#1087](https://github.com/loopingz/webda.io/issues/1087)) ([d82fc7b](https://github.com/loopingz/webda.io/commit/d82fc7b428b576e6f575e65fc9824b3f9fe05675))
* **core:** packaging phase, commands that build artifacts skip the configuration sources ([#1226](https://github.com/loopingz/webda.io/issues/1226)) ([d7aa285](https://github.com/loopingz/webda.io/commit/d7aa285f397d1ed257d4466bf2d9224926f76876))


### Bug Fixes

* **core,workout:** handle EPIPE in ConsoleLogger and persist MemoryStore atomically ([5d8d1bf](https://github.com/loopingz/webda.io/commit/5d8d1bfcf7262dd348464be6b6c7430eade23b18))
* **core,workout:** route CLI operations through callOperation, enable InteractiveConsoleLogger, and export useLogLevel ([77204e4](https://github.com/loopingz/webda.io/commit/77204e4f16f7acc01845cccde828b6234487d451))
* **core:** avoid mutating headers in HttpContext.getUniqueHeader ([#1204](https://github.com/loopingz/webda.io/issues/1204)) ([3bca4b8](https://github.com/loopingz/webda.io/commit/3bca4b86350ccbe56b8e7da44050f690a76904b9))
* **core:** Binary loaded from a store reports its content and reads it ([ffd3894](https://github.com/loopingz/webda.io/commit/ffd38948e624b28b073edaffd61eee4c61d28162)), closes [#1228](https://github.com/loopingz/webda.io/issues/1228)
* **core:** call an operation without parameters without arguments ([#1127](https://github.com/loopingz/webda.io/issues/1127)) ([fa864a2](https://github.com/loopingz/webda.io/commit/fa864a24de653790526d3e66b08a3af9f0805656)), closes [#1107](https://github.com/loopingz/webda.io/issues/1107)
* **core:** do not package the machine-derived registry key ([b1df65b](https://github.com/loopingz/webda.io/commit/b1df65b97acc6af6b9397b47ab51769071b1a0af))
* **core:** do not warn about an absent provider of a shared command ([#1141](https://github.com/loopingz/webda.io/issues/1141)) ([7d64040](https://github.com/loopingz/webda.io/commit/7d64040bb336e4de0536f2894a757d163ba78969)), closes [#1121](https://github.com/loopingz/webda.io/issues/1121)
* **core:** getApiUrl and getLocales read the application parameters ([7006467](https://github.com/loopingz/webda.io/commit/7006467c48e89645b74b4ba64cc75e945b953c9d))
* **core:** guard services in computeServicesConfiguration ([8c260cb](https://github.com/loopingz/webda.io/commit/8c260cbcf92bbc1e0c8fde2a7e42d6b4a5d7737d))
* **core:** handle null properties and deleteProperty in Session.getProxy ([#1206](https://github.com/loopingz/webda.io/issues/1206)) ([ba6f108](https://github.com/loopingz/webda.io/commit/ba6f108a08c105a081f234c2418283219def8d86))
* **core:** include version in fallback Configuration ([1ae0cf9](https://github.com/loopingz/webda.io/commit/1ae0cf95dd2891c01d711faf968707931a664f1b))
* **core:** initialize this.application before accessing workerOutput ([#1203](https://github.com/loopingz/webda.io/issues/1203)) ([143eaf0](https://github.com/loopingz/webda.io/commit/143eaf0be0d45e30f34c98fe37a1ad4f945e1002))
* **core:** keep binary uploads out of JSON parsing and logs ([9497abf](https://github.com/loopingz/webda.io/commit/9497abfede61c10f45e684db7a9f8fb0f2790ef3)), closes [#1114](https://github.com/loopingz/webda.io/issues/1114)
* **core:** make sinon optional in WebdaTest, fall back to webda.config.json, and sanitize log filenames ([fa2dea8](https://github.com/loopingz/webda.io/commit/fa2dea8712cca889e33da52f619255a21a5fbbe7))
* **core:** merge a service command group with the operations of the same name ([#1138](https://github.com/loopingz/webda.io/issues/1138)) ([3c416d1](https://github.com/loopingz/webda.io/commit/3c416d175ff7bab2f4e74f1c9dffdaf7b8ad2d60)), closes [#1118](https://github.com/loopingz/webda.io/issues/1118)
* **core:** name mock function in cli.spec.ts for eslint func-names ([ef0126a](https://github.com/loopingz/webda.io/commit/ef0126a39dfaec02601c511f900a70c5bbed6fd9))
* **core:** normalize all path params and return 0 on equal paths in Router.comparePath ([#1213](https://github.com/loopingz/webda.io/issues/1213)) ([3512795](https://github.com/loopingz/webda.io/commit/35127959dc322e58dbded53fb6e554074bad2e93))
* **core:** refuse unknown fields in the REST query body ([#1144](https://github.com/loopingz/webda.io/issues/1144)) ([1844dbf](https://github.com/loopingz/webda.io/commit/1844dbf508cd3711c74c4fd5e6bdd899103de683)), closes [#1124](https://github.com/loopingz/webda.io/issues/1124)
* **core:** resolve short service types when loading capabilities ([303a075](https://github.com/loopingz/webda.io/commit/303a0759527f269d3449d4b07581fcbe21df7fed))
* **fs:** stream FileBinary downloads when no url is configured ([#1133](https://github.com/loopingz/webda.io/issues/1133)) ([090343c](https://github.com/loopingz/webda.io/commit/090343c0cf0ff0499c50fbaba41f032753ba860e)), closes [#1113](https://github.com/loopingz/webda.io/issues/1113)
* **models:** Webda 3 CoreModel rows belong to any table root ([5774263](https://github.com/loopingz/webda.io/commit/577426378332804e5fbf66cc0d3409c55230aa01))
* **otel:** name server spans after the route template ([#1140](https://github.com/loopingz/webda.io/issues/1140)) ([c8036a2](https://github.com/loopingz/webda.io/commit/c8036a292ced3739b1bf4c9727e1d6d8e265d942)), closes [#1120](https://github.com/loopingz/webda.io/issues/1120)
* route lookups leave the request parameters, a missing key is a typed 404 ([#1231](https://github.com/loopingz/webda.io/issues/1231)) ([2cf7e25](https://github.com/loopingz/webda.io/commit/2cf7e25ccf5375144b436a4342026d9dac9acfd6))
* warn on store key collisions; Cosmos bulk delete/update ([#1095](https://github.com/loopingz/webda.io/issues/1095)) ([07c934b](https://github.com/loopingz/webda.io/commit/07c934ba117f35d4457ffa2c5dc310d4f75ad955))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-rc.2
    * @webda/models bumped to 4.0.0-rc.2
    * @webda/ql bumped to 4.0.0-rc.2
    * @webda/utils bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/content-mapper bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2
  * peerDependencies
    * @webda/test bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/core-v4.0.0-beta.14...core-v4.0.0-rc.1) (2026-11-14)


### Features

* **core:** client queries are not HTML-sanitized, their literals are per attribute ([#1081](https://github.com/loopingz/webda.io/issues/1081)) ([83f6be0](https://github.com/loopingz/webda.io/commit/83f6be062cbf954c62e754a5b742181de7b273c0))
* **core:** per-attribute opt-out of input HTML sanitization ([#1076](https://github.com/loopingz/webda.io/issues/1076)) ([3f43c45](https://github.com/loopingz/webda.io/commit/3f43c45d074f1a690860fc46253c179c11e5de3b))
* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))
* **ql:** SELECT field lists at runtime (partial results) ([#1075](https://github.com/loopingz/webda.io/issues/1075)) ([fdbf962](https://github.com/loopingz/webda.io/commit/fdbf9620d72cff70725c24463f453bfe170bf473))


### Bug Fixes

* sqlite on Node 22, stable gcp module file, deterministic downloadTo test ([#1070](https://github.com/loopingz/webda.io/issues/1070)) ([d992918](https://github.com/loopingz/webda.io/commit/d992918039c3f7006c8c522ea250d70027a10f99))


### Performance Improvements

* cache compiler queries and git information, stop the file configuration watcher ([#1066](https://github.com/loopingz/webda.io/issues/1066)) ([93d432f](https://github.com/loopingz/webda.io/commit/93d432fc1e040a701433d53db560b8b6ff7e4c4c))
* **core:** map routes lazily and speed up the slowest unit tests ([#1065](https://github.com/loopingz/webda.io/issues/1065)) ([c0babaa](https://github.com/loopingz/webda.io/commit/c0babaaa1f9fa8be8c2fa65bb8794d297c41bea3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-rc.1
    * @webda/decorators bumped to 4.0.0-rc.1
    * @webda/models bumped to 4.0.0-rc.1
    * @webda/ql bumped to 4.0.0-rc.1
    * @webda/utils bumped to 4.0.0-rc.1
    * @webda/workout bumped to 4.0.0-rc.1
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.1
    * @webda/content-mapper bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1
  * peerDependencies
    * @webda/test bumped to 4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/core-v4.0.0-beta.13...core-v4.0.0-beta.14) (2026-11-10)


### ⚠ BREAKING CHANGES

* **utils:** JSONC load and parse helpers now return plain data by default. Pass { edit: true } when comments and formatting must survive edits.

### Features

* **core:** add generic MigrationStore for live store-to-store data migration ([#1061](https://github.com/loopingz/webda.io/issues/1061)) ([bc6e957](https://github.com/loopingz/webda.io/commit/bc6e957961c9768397888671f377b9d472693c12))


### Performance Improvements

* **utils:** make JSONC editing opt-in ([#1058](https://github.com/loopingz/webda.io/issues/1058)) ([8e03c9f](https://github.com/loopingz/webda.io/commit/8e03c9f1bc1cf4efaf724c0a7f407a7196a85c06))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-beta.14
    * @webda/models bumped to 4.0.0-beta.14
    * @webda/ql bumped to 4.0.0-beta.11
    * @webda/utils bumped to 4.0.0-beta.13
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/core-v4.0.0-beta.12...core-v4.0.0-beta.13) (2026-11-04)


### ⚠ BREAKING CHANGES

* **otel:** @webda/otel no longer honors an incoming traceparent from any caller: list upstream services in trustedTraceSources (default []) or cross-service traces split. traceExporter.sampling now applies to the auto-instrumented HTTP and database spans (ParentBased ratio sampler). The HTTP instrumentation's incoming SERVER spans and the router span are replaced by Webda's SERVER span on every entry point. The Router emits CORS response headers for the origins of the website parameter and the CORS filters; Lambda OPTIONS without Origin no longer gets Access-Control-Max-Age/Allow-Headers. See the Upgrading section of packages/otel/README.md.
* **core:** complete action REST bindings and OpenAPI ([#996](https://github.com/loopingz/webda.io/issues/996))

### Features

* **auth:** store the password escrow with the password change ([#1018](https://github.com/loopingz/webda.io/issues/1018)) ([712e1ef](https://github.com/loopingz/webda.io/commit/712e1ef5abe616b50062c37529fa7613428ce4c1))
* **azure:** add Azure services, Container Apps and Functions deployers ([#998](https://github.com/loopingz/webda.io/issues/998)) ([6c7b1aa](https://github.com/loopingz/webda.io/commit/6c7b1aa386b8930c125ce5c975e74ec0c21e686b))
* **cloudevents:** CloudEventsReceiver, KnativeBrokerPubSub and Knative Trigger manifests ([#1025](https://github.com/loopingz/webda.io/issues/1025)) ([2f82dde](https://github.com/loopingz/webda.io/commit/2f82ddeec99c9d8247f9e5fe2fa911dc6050641a))
* **core,kubernetes:** ClusterService with leader election and whenLeader() ([#1004](https://github.com/loopingz/webda.io/issues/1004)) ([095a497](https://github.com/loopingz/webda.io/commit/095a497dbd1c12629ac32c32f6fc38127c6c85f8))
* **core:** Add a dry mode for Operations ([#767](https://github.com/loopingz/webda.io/issues/767)) ([#910](https://github.com/loopingz/webda.io/issues/910)) ([1f445d7](https://github.com/loopingz/webda.io/commit/1f445d76002d83f56cbca5ac11e808763f4d58f1))
* **core:** complete action REST bindings and OpenAPI ([#996](https://github.com/loopingz/webda.io/issues/996)) ([d9ddb34](https://github.com/loopingz/webda.io/commit/d9ddb34f2ec01bece5c4ca64631e14fe6d3d6264))
* **core:** feature flags on operations ([#766](https://github.com/loopingz/webda.io/issues/766)) ([#909](https://github.com/loopingz/webda.io/issues/909)) ([e016771](https://github.com/loopingz/webda.io/commit/e0167716ce45c6780c561578b2d92a1c7463316b))
* **core:** GlobalOperationContext and useSystem() for system operation calls ([#1003](https://github.com/loopingz/webda.io/issues/1003)) ([b5dc9ef](https://github.com/loopingz/webda.io/commit/b5dc9ef86ce6213c27e186867bdd4b7ba9c323df))
* **core:** hand the caller context to getProtectedAttributes (per-caller field write rules) ([#1020](https://github.com/loopingz/webda.io/issues/1020)) ([8118f69](https://github.com/loopingz/webda.io/commit/8118f698a2730f207f8e6623a35480d00a37ab47))
* **core:** operation transaction participants ([#980](https://github.com/loopingz/webda.io/issues/980)) ([f4d49d6](https://github.com/loopingz/webda.io/commit/f4d49d6eeae73968b379592c242cd9957f51da64))
* **core:** refuse to start when a [@webda](https://github.com/webda) package is loaded twice ([#965](https://github.com/loopingz/webda.io/issues/965)) ([b67f2d4](https://github.com/loopingz/webda.io/commit/b67f2d43192591f25e6c99a6fe575e64d3a519d2))
* **core:** validate symmetry of model relations and store routing ([#458](https://github.com/loopingz/webda.io/issues/458)) ([#905](https://github.com/loopingz/webda.io/issues/905)) ([3754359](https://github.com/loopingz/webda.io/commit/37543596ca25bbea2a2c1f83d0f438f047b884ec))
* **kubernetes:** KnativeDeployer with Cloud Run support, HttpServer $PORT, health route and graceful drain ([#1021](https://github.com/loopingz/webda.io/issues/1021)) ([c000a3c](https://github.com/loopingz/webda.io/commit/c000a3c454ae0afe8914c9af59da423ca9f698c7))
* **models:** add permission-aware polymorphic links ([#997](https://github.com/loopingz/webda.io/issues/997)) ([004562e](https://github.com/loopingz/webda.io/commit/004562e14b3bf47d61b29dcee5a430ae8082f4b5))
* **oauth,oidc:** shared login across applications with remote resource-bound access tokens ([#993](https://github.com/loopingz/webda.io/issues/993)) ([2c9778a](https://github.com/loopingz/webda.io/commit/2c9778ac61ec09cddd54fcbeb104d3b7c8829e63)), closes [#992](https://github.com/loopingz/webda.io/issues/992)
* **oauth:** let one refresh-token family mint tokens for several resources ([#1056](https://github.com/loopingz/webda.io/issues/1056)) ([9b0832b](https://github.com/loopingz/webda.io/commit/9b0832b825663add30e8975966b7319d8922afa9)), closes [#1049](https://github.com/loopingz/webda.io/issues/1049)
* **otel:** on-demand web tracing (W3C trace context, X-Webda-Trace token, every entry point) ([#1029](https://github.com/loopingz/webda.io/issues/1029)) ([3d5387b](https://github.com/loopingz/webda.io/commit/3d5387bf5f1a3b505a580637daa83e1a362c23de))
* **sealed:** offline decrypt-on-read, sealed-field query warning, escrow kid precondition, set size cap ([#1022](https://github.com/loopingz/webda.io/issues/1022)) ([5be9b53](https://github.com/loopingz/webda.io/commit/5be9b53aafacda210eda0163158273444d5c471a))


### Bug Fixes

* **core,graphql:** escape OpenAPI JSON in Swagger HTML and URLs in GraphiQL ([#1046](https://github.com/loopingz/webda.io/issues/1046)) ([11d1854](https://github.com/loopingz/webda.io/commit/11d18542ddc13a60e7aaf8e659e62ea68af254ac))
* **core:** advertise CLI requirements in operations listing ([#994](https://github.com/loopingz/webda.io/issues/994)) ([2c0264a](https://github.com/loopingz/webda.io/commit/2c0264a4063d62ddd81fbaf8ec62b58b7d53f6ae))
* **core:** answer operation results with their toDTO, as the caller ([#990](https://github.com/loopingz/webda.io/issues/990)) ([4b944b6](https://github.com/loopingz/webda.io/commit/4b944b688ab98f333eb14e802929882576fd3142))
* **core:** bind JWT cookie purpose and cap kid-derived HMAC key index ([#1032](https://github.com/loopingz/webda.io/issues/1032)) ([76d1a05](https://github.com/loopingz/webda.io/commit/76d1a05b2fe10836a87e402f33459904307051a3))
* **core:** enforce Origin check on cookie-authenticated mutations and WebSocket upgrades ([#1037](https://github.com/loopingz/webda.io/issues/1037)) ([4b7546f](https://github.com/loopingz/webda.io/commit/4b7546f374c1d0487066fc416ff3872c439c79ea))
* **core:** keep the session when refreshes race with the same token ([#1053](https://github.com/loopingz/webda.io/issues/1053)) ([6fdb416](https://github.com/loopingz/webda.io/commit/6fdb4168e383b079b8a47d09a2bf46e61534a596)), closes [#1052](https://github.com/loopingz/webda.io/issues/1052)
* **core:** keep WebSocket upgrades working when a service failed to load ([#1051](https://github.com/loopingz/webda.io/issues/1051)) ([074059d](https://github.com/loopingz/webda.io/commit/074059d2c545b594bc9d7559371bc50a5e69acd1))
* remediate CodeQL security and quality alerts ([#995](https://github.com/loopingz/webda.io/issues/995)) ([3ce3fb3](https://github.com/loopingz/webda.io/commit/3ce3fb31f879f0508b2cb83b34bd554c47b294e4))
* **security:** address medium and low security review findings (AGY-018 to AGY-036) ([#1050](https://github.com/loopingz/webda.io/issues/1050)) ([8de0715](https://github.com/loopingz/webda.io/commit/8de0715354ba3dd7f6afbca406eb8269ab6d748c))
* **sql:** relational store polish: review minors, @Index/@Unique, foreignKeysToJsonb, importFromJsonb ([#1023](https://github.com/loopingz/webda.io/issues/1023)) ([277555f](https://github.com/loopingz/webda.io/commit/277555fb450ef1e926cd4ace68be8cab72d116f3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-beta.13
    * @webda/decorators bumped to 4.0.0-beta.6
    * @webda/models bumped to 4.0.0-beta.13
    * @webda/ql bumped to 4.0.0-beta.10
    * @webda/utils bumped to 4.0.0-beta.12
    * @webda/workout bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.13
    * @webda/content-mapper bumped to 4.0.0-beta.11
    * @webda/test bumped to 4.0.0-beta.9
  * peerDependencies
    * @webda/test bumped to 4.0.0-beta.9

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/core-v4.0.0-beta.11...core-v4.0.0-beta.12) (2026-10-22)


### ⚠ BREAKING CHANGES

* Webda/Mailer moved to @webda/mailer
* **core:** instance actions declaring non-context parameters now receive them instead of the operation context. Take the context with a context-typed parameter or useContext().
* **core:** instance canAct overrides must match canAct(context: CanActContext, action: string).
* **utils:** @webda/tsc-esm is no longer published. Import its types and helpers from @webda/utils, and createClassDecorator, createPropertyDecorator and createMethodDecorator from @webda/decorators.

### Features

* @webda/templates and @webda/mailer, keep only mailer contracts in core ([#58](https://github.com/loopingz/webda.io/issues/58)) ([#984](https://github.com/loopingz/webda.io/issues/984)) ([58e6ee6](https://github.com/loopingz/webda.io/commit/58e6ee6cddf42f58776d18a4c94fc2528846d6e2))
* **auth:** add an SMS second factor with a pluggable SmsSender ([#979](https://github.com/loopingz/webda.io/issues/979)) ([05a9bf2](https://github.com/loopingz/webda.io/commit/05a9bf2b825add2a24ff3164cf17bba274912de1)), closes [#61](https://github.com/loopingz/webda.io/issues/61)
* **auth:** track MFA verification time and enforce step-up freshness (maxMfaAge) ([#963](https://github.com/loopingz/webda.io/issues/963)) ([86cda56](https://github.com/loopingz/webda.io/commit/86cda56d06e3812c3e80a34d2b93488b2254a934))
* **binary:** attach direct uploads on verified client completion ([#944](https://github.com/loopingz/webda.io/issues/944)) ([736942e](https://github.com/loopingz/webda.io/commit/736942eb194f66924ceeaefd14d8515c2d0b84d7))
* **core:** list model plural aliases in GET /operations ([#943](https://github.com/loopingz/webda.io/issues/943)) ([417a3ec](https://github.com/loopingz/webda.io/commit/417a3ec644c55cf8f51e4e53fa1972615856e647))
* **core:** make `package --config-only` output runnable with an inline $packaged marker ([#962](https://github.com/loopingz/webda.io/issues/962)) ([b0d8450](https://github.com/loopingz/webda.io/commit/b0d8450664082fa8c58256b9b9e572bacfbc2899)), closes [#871](https://github.com/loopingz/webda.io/issues/871)
* **core:** model actions receive their typed parameters ([#946](https://github.com/loopingz/webda.io/issues/946), phase 1) ([#955](https://github.com/loopingz/webda.io/issues/955)) ([7e8eebd](https://github.com/loopingz/webda.io/commit/7e8eebd47af7748936272c43869152bf1716b485))
* **core:** read CryptoService keys from a file instead of the registry ([#961](https://github.com/loopingz/webda.io/issues/961)) ([08f3636](https://github.com/loopingz/webda.io/commit/08f36361098db3ea03e8552fc9fd7a97dc699c5d)), closes [#892](https://github.com/loopingz/webda.io/issues/892)
* end-to-end encrypted model fields (SealedField, UserKeys, @webda/sealed-client) ([#941](https://github.com/loopingz/webda.io/issues/941)) ([fbc5bd2](https://github.com/loopingz/webda.io/commit/fbc5bd24b1f60c87c53c33f9d1650634834c894e))
* **mcp,oauth:** dynamic client registration, resource-bound tokens and insufficient_scope ([#901](https://github.com/loopingz/webda.io/issues/901)) ([#988](https://github.com/loopingz/webda.io/issues/988)) ([f75c854](https://github.com/loopingz/webda.io/commit/f75c8548791ef77a81bca304e4f5e5f84094b807))
* opt-in total count for paginated queries (Repository.count, REST/GraphQL total) ([#967](https://github.com/loopingz/webda.io/issues/967)) ([b43e6d1](https://github.com/loopingz/webda.io/commit/b43e6d18820773d24a8b754013dc4dec4c57e1c7))
* **postgres,amqp:** push-based queue consumption (LISTEN/NOTIFY, basic.consume) ([#966](https://github.com/loopingz/webda.io/issues/966)) ([a416c0f](https://github.com/loopingz/webda.io/commit/a416c0f99c685d27d8483f83e2d92b328dd2093b))
* **sql-schema:** relational schema plan built from model metadata ([#937](https://github.com/loopingz/webda.io/issues/937)) ([6f50192](https://github.com/loopingz/webda.io/commit/6f5019210a7a3f84bddad061db931c31d98f4524))


### Bug Fixes

* **content-mapper:** record relation aliases, the ModelRelated attribute and [@enum](https://github.com/enum) values ([#940](https://github.com/loopingz/webda.io/issues/940)) ([6e7e701](https://github.com/loopingz/webda.io/commit/6e7e7018343671a1e4a11de0b447bb4a959a997b))
* **core:** body cannot override path params ([#947](https://github.com/loopingz/webda.io/issues/947)); feat(models)!: typed instance canAct ([#948](https://github.com/loopingz/webda.io/issues/948)) ([30d534b](https://github.com/loopingz/webda.io/commit/30d534bddb85ae60389209dbfe465b8a27ed71f6))
* **core:** Queue.consume waits between receives returning no message ([#920](https://github.com/loopingz/webda.io/issues/920)) ([7a41465](https://github.com/loopingz/webda.io/commit/7a41465f0afbc264e5409dfd491f3a3212408bf2))
* **core:** read the full body for DomainService create/update/patch ([#970](https://github.com/loopingz/webda.io/issues/970)) ([2212135](https://github.com/loopingz/webda.io/commit/22121359680de0650d60a5b6b35c7a60ac18d38e))


### Performance Improvements

* **core:** enable the Node compile cache in the webda launcher ([#975](https://github.com/loopingz/webda.io/issues/975)) ([cd48c82](https://github.com/loopingz/webda.io/commit/cd48c82687fa63507b53419a901bd5a4f2e65e23))
* **core:** import sanitize-html on use ([#960](https://github.com/loopingz/webda.io/issues/960)) ([4418f51](https://github.com/loopingz/webda.io/commit/4418f51c376aa63f8f6583d585f936537fd42405))
* **models:** index MemoryStore storage by stored type ([#977](https://github.com/loopingz/webda.io/issues/977)) ([d4f2ddb](https://github.com/loopingz/webda.io/commit/d4f2ddb5827759ef216bd24fe62a4ebefdfcd0e2)), closes [#922](https://github.com/loopingz/webda.io/issues/922)


### Code Refactoring

* **utils:** merge @webda/tsc-esm into @webda/utils and remove it ([#942](https://github.com/loopingz/webda.io/issues/942)) ([efcf87c](https://github.com/loopingz/webda.io/commit/efcf87c5adb1b697c4cf433545efb09a51459837))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-beta.12
    * @webda/models bumped to 4.0.0-beta.12
    * @webda/ql bumped to 4.0.0-beta.9
    * @webda/utils bumped to 4.0.0-beta.11
    * @webda/workout bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.12
    * @webda/content-mapper bumped to 4.0.0-beta.10
    * @webda/test bumped to 4.0.0-beta.8
  * peerDependencies
    * @webda/test bumped to 4.0.0-beta.8

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/core-v4.0.0-beta.10...core-v4.0.0-beta.11) (2026-10-16)


### Features

* **core:** apply webda.cli include/exclude to operation commands ([#931](https://github.com/loopingz/webda.io/issues/931)) ([7907541](https://github.com/loopingz/webda.io/commit/7907541c29b4c78c76ff1255a79974ca7e610d62))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-beta.11
    * @webda/models bumped to 4.0.0-beta.11
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.11

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/core-v4.0.0-beta.9...core-v4.0.0-beta.10) (2026-10-15)


### Features

* **auth:** add model-scoped MFA with typed behavior configuration ([#888](https://github.com/loopingz/webda.io/issues/888)) ([ee068e8](https://github.com/loopingz/webda.io/commit/ee068e879ba3b49ccfcd103c3cbb9b72a9a9a9e5))
* **auth:** TLS client certificate (mTLS) authentication ([#834](https://github.com/loopingz/webda.io/issues/834)) ([#899](https://github.com/loopingz/webda.io/issues/899)) ([5bf7996](https://github.com/loopingz/webda.io/commit/5bf7996fb9ac76506f8d1f2311f7e4453159e54e))
* **core:** add slow query logger for WebdaQL ([#244](https://github.com/loopingz/webda.io/issues/244)) ([#903](https://github.com/loopingz/webda.io/issues/903)) ([827781d](https://github.com/loopingz/webda.io/commit/827781d30c843e9e0871416f780730eb8ae0ca5d))
* **core:** route aliases in Router ([#684](https://github.com/loopingz/webda.io/issues/684)) ([#908](https://github.com/loopingz/webda.io/issues/908)) ([b5f48f9](https://github.com/loopingz/webda.io/commit/b5f48f98f2ca05846653b1042ffcb930070d7981))
* **core:** URL-addressed getContent / putContent with Readable in and out ([#377](https://github.com/loopingz/webda.io/issues/377)) ([#904](https://github.com/loopingz/webda.io/issues/904)) ([2323103](https://github.com/loopingz/webda.io/commit/2323103b21e5c6b6d3dd31de0398302e9be4ea15))
* delegated OAuth 2.1 tokens with operation-level consent ([#928](https://github.com/loopingz/webda.io/issues/928)) ([44709d6](https://github.com/loopingz/webda.io/commit/44709d6adea6a7e346ada3bb7bd309ef3d9a54e0))
* **oidc:** @webda/oidc workload identity and trust between applications ([#832](https://github.com/loopingz/webda.io/issues/832)) ([#896](https://github.com/loopingz/webda.io/issues/896)) ([51719bf](https://github.com/loopingz/webda.io/commit/51719bf07b9abcc798c9191c385c4e11365561d4))
* webda.cli in package.json — command selection, runCli and a generated app executable ([#927](https://github.com/loopingz/webda.io/issues/927)) ([10f68c6](https://github.com/loopingz/webda.io/commit/10f68c658f417cc102cab45f235ca82aa8d6d345))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-beta.10
    * @webda/models bumped to 4.0.0-beta.10
    * @webda/utils bumped to 4.0.0-beta.10
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.10
    * @webda/content-mapper bumped to 4.0.0-beta.9

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/core-v4.0.0-beta.8...core-v4.0.0-beta.9) (2026-10-14)


### ⚠ BREAKING CHANGES

* the unused store parameters modelAliases, defaultModel and forceModel are removed; use @WebdaAlias for renamed models. The runtime MigrationStore is removed: use webda migrate.

### Features

* **postgres:** read and migrate Webda 3 data in place ([#889](https://github.com/loopingz/webda.io/issues/889)) ([#895](https://github.com/loopingz/webda.io/issues/895)) ([2186dc7](https://github.com/loopingz/webda.io/commit/2186dc7f77141e2c1fae72e26d0c08a163f2bca7))
* **ql:** add NOW() time function with duration offset ([#856](https://github.com/loopingz/webda.io/issues/856)) ([#886](https://github.com/loopingz/webda.io/issues/886)) ([653ecd0](https://github.com/loopingz/webda.io/commit/653ecd05327a02c828cae9c7cac02b34af251f67))
* **sdk:** typed frontend SDK over REST, GraphQL, gRPC and offline ([#850](https://github.com/loopingz/webda.io/issues/850)) ([#885](https://github.com/loopingz/webda.io/issues/885)) ([4d68a6a](https://github.com/loopingz/webda.io/commit/4d68a6ade4e5a12c3a836979dd04f5184b172b72))
* transparent Webda 3 → 4 data upgrade — legacy types, store migrations (core) ([#889](https://github.com/loopingz/webda.io/issues/889)) ([#890](https://github.com/loopingz/webda.io/issues/890)) ([01d4efb](https://github.com/loopingz/webda.io/commit/01d4efb22e676111318ee28fdc748575e0c85f33))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-beta.9
    * @webda/models bumped to 4.0.0-beta.9
    * @webda/ql bumped to 4.0.0-beta.8
    * @webda/utils bumped to 4.0.0-beta.9
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.9
    * @webda/content-mapper bumped to 4.0.0-beta.8

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/core-v4.0.0-beta.7...core-v4.0.0-beta.8) (2026-10-12)


### Bug Fixes

* beta runtime — Postgres client, Redirect Location, OpenAPI copy, REST query 400, GraphQL names, module paths ([#876](https://github.com/loopingz/webda.io/issues/876)) ([8e62b1f](https://github.com/loopingz/webda.io/commit/8e62b1f1f746d4002093ce17987f1a1325bb3de9))
* enable strict mode in ql, oci, fs and auth ([#874](https://github.com/loopingz/webda.io/issues/874)) ([dec29f6](https://github.com/loopingz/webda.io/commit/dec29f657429eea40a21f0cae901af1e2c46074d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-beta.8
    * @webda/models bumped to 4.0.0-beta.8
    * @webda/ql bumped to 4.0.0-beta.7
    * @webda/tsc-esm bumped to 4.0.0-beta.8
    * @webda/utils bumped to 4.0.0-beta.8
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.8
    * @webda/test bumped to 4.0.0-beta.7
  * peerDependencies
    * @webda/test bumped to 4.0.0-beta.7

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/core-v4.0.0-beta.6...core-v4.0.0-beta.7) (2026-10-11)


### ⚠ BREAKING CHANGES

* GraphQL now exposes every non-CRUD operation by default (opt out with exposeOperations: []); titled nested input types are renamed <title>Input; the Object scalar no longer JSON-parses string variables; duplicate GraphQL type/field names are startup errors; operations declaring grpc.streaming: "client" | "bidi" now receive an async iterable of messages instead of a collected array.
* **iam:** canCallOperation() from @webda/core now returns Promise<boolean> so awaited operation authorizers can run. Callers must await it: a non-awaited Promise is truthy and would allow every operation.

### Features

* **core:** config encrypt encrypts every secret field, --check fails on unencrypted secrets ([#854](https://github.com/loopingz/webda.io/issues/854)) ([8926a02](https://github.com/loopingz/webda.io/commit/8926a024a527b4f5271cfa2b1e8a4e4535167620))
* **core:** pki configuration encrypter and default encrypter ([#851](https://github.com/loopingz/webda.io/issues/851)) ([8777e06](https://github.com/loopingz/webda.io/commit/8777e063e1f4ef580cb21b447e63ff6e1d7e973c))
* **core:** support any WHATWG charset in getRawBodyAsString ([#221](https://github.com/loopingz/webda.io/issues/221)) ([#859](https://github.com/loopingz/webda.io/issues/859)) ([600d01c](https://github.com/loopingz/webda.io/commit/600d01c8121f195b68b5f23fedbc42934688c635))
* **iam:** IAM policies for operations, evaluated with Casbin ([#830](https://github.com/loopingz/webda.io/issues/830)) ([32a84db](https://github.com/loopingz/webda.io/commit/32a84dbbe7b534ecba557fff4c4b6e3ea172ea9b))
* **oci:** reproducible image builds ([#825](https://github.com/loopingz/webda.io/issues/825)) ([845cd5b](https://github.com/loopingz/webda.io/commit/845cd5ba24db80c7e3b2804dd28a1c3c717887a9))
* stable and documented configuration secret encryption ([#837](https://github.com/loopingz/webda.io/issues/837)) ([55fad94](https://github.com/loopingz/webda.io/commit/55fad94e96537c0b44ade1cdfb88e4b5e6c6035b))
* streaming operations on gRPC, WebSocket and GraphQL ([#829](https://github.com/loopingz/webda.io/issues/829)) ([e67bfea](https://github.com/loopingz/webda.io/commit/e67bfea1984e32ad7172e486602cb532369e62f5))


### Bug Fixes

* **core:** report unknown CLI commands instead of exiting silently ([#846](https://github.com/loopingz/webda.io/issues/846)) ([851df1f](https://github.com/loopingz/webda.io/commit/851df1fecb3482f71a680b55c4d696364bb08eb5))
* **core:** save the session and send every cookie on HTTP responses ([#824](https://github.com/loopingz/webda.io/issues/824)) ([c1ae0b0](https://github.com/loopingz/webda.io/commit/c1ae0b0530f3b68b61e355347ad986c9439cce47))
* **core:** show service logs in the CLI and report configuration service errors ([#852](https://github.com/loopingz/webda.io/issues/852)) ([5bda419](https://github.com/loopingz/webda.io/commit/5bda419c408faac9709d7b49f1b25ed97424e397))
* support Windows paths when loading and building modules ([#827](https://github.com/loopingz/webda.io/issues/827)) ([0d88747](https://github.com/loopingz/webda.io/commit/0d8874761196fcf09ac72bf9dc5bb31f8cfb87e1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-beta.7
    * @webda/models bumped to 4.0.0-beta.7
    * @webda/tsc-esm bumped to 4.0.0-beta.7
    * @webda/utils bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.7
    * @webda/content-mapper bumped to 4.0.0-beta.7

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/core-v4.0.0-beta.5...core-v4.0.0-beta.6) (2026-10-09)


### ⚠ BREAKING CHANGES

* **ql:** DELETE, UPDATE, SELECT, SET and WHERE are reserved uppercase keywords; Query.type is required; parse().toString() prints the canonical query instead of the source tokens; the root parse rule is now `(statement | filterQuery) EOF` for code walking the ANTLR tree.

### Features

* **core:** webda -d &lt;deployment&gt; package ([#819](https://github.com/loopingz/webda.io/issues/819)) ([7cb5677](https://github.com/loopingz/webda.io/commit/7cb5677a6e55b239d1165cbeafa9e297113fcbe0))
* **ql:** WebdaQL DELETE/UPDATE/SELECT statements, bulk deleteMany/updateMany, filter-only Query operations ([#818](https://github.com/loopingz/webda.io/issues/818)) ([add9503](https://github.com/loopingz/webda.io/commit/add95031aff982cd69a635c519b4ddaa6874ecbe))
* store-agnostic aggregations (Model.aggregate, SELECT … GROUP BY) ([#820](https://github.com/loopingz/webda.io/issues/820)) ([9eca947](https://github.com/loopingz/webda.io/commit/9eca947fdd0cbf456690cb61c9a30c66c22be1ad))


### Bug Fixes

* **core:** make @Bean work with configuration service and services config ([#821](https://github.com/loopingz/webda.io/issues/821)) ([607c317](https://github.com/loopingz/webda.io/commit/607c317c6815f9fe5ba2261173085553e9177a23))
* **deps:** upgrade nodemailer, deepmerge-ts, jsondiffpatch, faker and OpenTelemetry (security) ([#816](https://github.com/loopingz/webda.io/issues/816)) ([f082ab8](https://github.com/loopingz/webda.io/commit/f082ab8926ae1b54e0da009d8ebd9ce6d5d33158))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-beta.6
    * @webda/models bumped to 4.0.0-beta.6
    * @webda/ql bumped to 4.0.0-beta.6
    * @webda/tsc-esm bumped to 4.0.0-beta.6
    * @webda/utils bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.6
    * @webda/content-mapper bumped to 4.0.0-beta.6
    * @webda/test bumped to 4.0.0-beta.6
  * peerDependencies
    * @webda/test bumped to 4.0.0-beta.6

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/core-v4.0.0-beta.4...core-v4.0.0-beta.5) (2026-10-08)


### ⚠ BREAKING CHANGES

* **core:** models defining canAct are now enforced on REST, gRPC and MCP operations; refused calls return 403. Query pages can be shorter than their LIMIT. OwnerModel ignores a client supplied _user. ResourceAcl.canAct signature changed to (context, action) and entries need a principal.

### Bug Fixes

* **core:** enforce model permissions on every transport, deny by default ([#810](https://github.com/loopingz/webda.io/issues/810)) ([24c1182](https://github.com/loopingz/webda.io/commit/24c11824f38999ef28ec7795c8af8d0ba862d9be))
* **packaging:** point every package's repository at its monorepo folder ([#812](https://github.com/loopingz/webda.io/issues/812)) ([3717b73](https://github.com/loopingz/webda.io/commit/3717b73c7a7b91348057d84c8e64ecf840c75cb1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-beta.5
    * @webda/decorators bumped to 4.0.0-beta.5
    * @webda/models bumped to 4.0.0-beta.5
    * @webda/ql bumped to 4.0.0-beta.5
    * @webda/tsc-esm bumped to 4.0.0-beta.5
    * @webda/utils bumped to 4.0.0-beta.5
    * @webda/workout bumped to 4.0.0-beta.5
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.5
    * @webda/content-mapper bumped to 4.0.0-beta.5
    * @webda/test bumped to 4.0.0-beta.5
  * peerDependencies
    * @webda/test bumped to 4.0.0-beta.5

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/core-v4.0.0-beta.3...core-v4.0.0-beta.4) (2026-10-08)


### ⚠ BREAKING CHANGES

* **google-auth:** configure the provider as its own service next to Authentication (redirects.success/failure, authorized_uris); the referer whitelist, no_referer, exposeScope, project_id, the GoogleAuth.Tokens event and getLocalClient are removed.
* **auth:** redesign authentication with @webda/auth ([#800](https://github.com/loopingz/webda.io/issues/800))

### Features

* **auth:** redesign authentication with @webda/auth ([#800](https://github.com/loopingz/webda.io/issues/800)) ([74dc5df](https://github.com/loopingz/webda.io/commit/74dc5df103bdf93cdab92b02ef966598e44e2735))
* deployers as commands (deployment units, CloudFormation/Lambda, daemonless OCI images) ([#796](https://github.com/loopingz/webda.io/issues/796)) ([2539cc9](https://github.com/loopingz/webda.io/commit/2539cc991c29e65a76659a379d72ce7a51ebb1e7))
* **google-auth:** port Google login onto @webda/auth with hardened OAuth flow ([#804](https://github.com/loopingz/webda.io/issues/804)) ([e4c4b57](https://github.com/loopingz/webda.io/commit/e4c4b570e4db6018b9891480fcac3e718e01f144))


### Bug Fixes

* release blockers for 4.0.0-beta.4 (create sinon, npm 10 install, google-auth) ([#801](https://github.com/loopingz/webda.io/issues/801)) ([bda2c97](https://github.com/loopingz/webda.io/commit/bda2c97e3fa16140f2969afe3c10c48bd7c72f66))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-beta.4
    * @webda/models bumped to 4.0.0-beta.4
    * @webda/utils bumped to 4.0.0-beta.4
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.4
    * @webda/content-mapper bumped to 4.0.0-beta.4

## [4.0.0-beta.3](https://github.com/loopingz/webda.io/compare/core-v4.0.0-beta.1...core-v4.0.0-beta.3) (2026-10-05)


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
* the `@webda/schema` package is removed, along with its `webda-schema-generator` CLI. Schema generation lives in `@webda/content-mapper` and is driven by `@webda/compiler`; nothing in the repo imported `@webda/schema` any more after the previous commit.
* **compiler:** model relations are now `type: "string"` in Input, Output and Stored schemas instead of an object with no properties, and six services gain the `type` property they inherit from ServiceParameters. Anything generated from these schemas — API validation, client types — changes with them.
* use AsyncLocalStorage for Context
* remove node 18 support
* remove expose for Store

### Features

* add @webda/debug package — introspection API + WebSocket live events ([#750](https://github.com/loopingz/webda.io/issues/750)) ([307b2f2](https://github.com/loopingz/webda.io/commit/307b2f2267f2eacd1be8ec4a44f47999e0c61931))
* add AbstractRepository and Store2Repository concept ([241595d](https://github.com/loopingz/webda.io/commit/241595d42e41590b582f7ee2ac6340f3b767750b))
* add Behavior and move Binary to Behavior ([ef05efb](https://github.com/loopingz/webda.io/commit/ef05efb3c7910d014336d3a3a0a102dfff38a1b6))
* add build hooks ([97016bc](https://github.com/loopingz/webda.io/commit/97016bcb9a7becfa87793fa6cc408784487e7e07))
* add codemod system ([bbc3086](https://github.com/loopingz/webda.io/commit/bbc3086c1bd4e5c9a7ec9a2ed14772cd8edbf477))
* add formatting for context ([54dee1e](https://github.com/loopingz/webda.io/commit/54dee1e09da052c5daba778bc45bccff15d033f4))
* add grpc module and sample-app webui ([#756](https://github.com/loopingz/webda.io/issues/756)) ([4a7df9a](https://github.com/loopingz/webda.io/commit/4a7df9aacff8ca5e16c57e5fa9f2e2f0dc786e2f))
* add metadata plugins ([ffcd62c](https://github.com/loopingz/webda.io/commit/ffcd62caf2990e958682319166a684823609637e))
* add openapi CLI command to export OpenAPI definition ([#748](https://github.com/loopingz/webda.io/issues/748)) ([a3a09bf](https://github.com/loopingz/webda.io/commit/a3a09bffd850cf7286354385c5f9c975a4cb5712))
* add rest domain service ([bfc72e6](https://github.com/loopingz/webda.io/commit/bfc72e64728c3f1e1348322156f1b04835d6db37))
* allow webda serve from @webda/core package ([69a6f01](https://github.com/loopingz/webda.io/commit/69a6f01cda754b68d3c8fb0694b47deaf8065159))
* blog-system Binary/Binaries demo + e2e suite, with framework fixes ([#771](https://github.com/loopingz/webda.io/issues/771)) ([fe7e187](https://github.com/loopingz/webda.io/commit/fe7e18786744134fb29447a9f139689abbbd4950))
* build on TypeScript 7.1; delete @webda/ts-plugin and ts-patch ([0008e97](https://github.com/loopingz/webda.io/commit/0008e97919524d44528a8e3e89ee27cfaa2ee93b))
* capability-based auto-injection for CLI commands ([#749](https://github.com/loopingz/webda.io/issues/749)) ([027f098](https://github.com/loopingz/webda.io/commit/027f098afb83796afab28d59cc04339f29bfad60))
* **compiler:** generate schemas with @webda/content-mapper ([af3b7c5](https://github.com/loopingz/webda.io/commit/af3b7c5daa3ba239210be2af490850cde3460d84))
* **content-mapper:** TypeScript 7.1 content mapper package ([9b57565](https://github.com/loopingz/webda.io/commit/9b57565a467d83671559fa4e2411124a5ae51109))
* **core:** add MCP operation hints, canCallOperation and the operationStreaming flag ([aebe2cc](https://github.com/loopingz/webda.io/commit/aebe2ccfcc875a49e51bdfc2d21459d2ffe0265b))
* **core:** carry the operation subject in operation events ([5f960f7](https://github.com/loopingz/webda.io/commit/5f960f79b32cd492a649f99fc9dca5b62952af76))
* **core:** flat models[] config + internal field migration (PR 1 of 3) ([#776](https://github.com/loopingz/webda.io/issues/776)) ([56d4b01](https://github.com/loopingz/webda.io/commit/56d4b01524be424508b80e2f1ed4f388174d73ad))
* **core:** let operations declare their subject with setOperationSubject ([07c3bdf](https://github.com/loopingz/webda.io/commit/07c3bdfae5b7f38abdf9e251354adf24a3fdf42c))
* **core:** read the audit log per subject, per actor or globally ([74783ae](https://github.com/loopingz/webda.io/commit/74783aebbc4d7e9f9908eeb283db45348e5e3069))
* **core:** record the operation subject on audit entries ([feb62c8](https://github.com/loopingz/webda.io/commit/feb62c87892d78978aa541f28ae4725edaddb112))
* **debug:** capture request/response details + 4xx error UX fixes ([#769](https://github.com/loopingz/webda.io/issues/769)) ([9709f47](https://github.com/loopingz/webda.io/commit/9709f47defe62b38788454734c88210641f5506a))
* default REST routes for operations, bean service fixes ([#755](https://github.com/loopingz/webda.io/issues/755)) ([ccebecf](https://github.com/loopingz/webda.io/commit/ccebecfe37fe5417f36a689fe4973901e450c82a))
* enhance debug panels ([#759](https://github.com/loopingz/webda.io/issues/759)) ([63e6e0c](https://github.com/loopingz/webda.io/commit/63e6e0c3bd7d72fb06b148c7344eb3021d186ae9))
* improve caching module ([08b2db5](https://github.com/loopingz/webda.io/commit/08b2db5d96cc4553d5ff2919cbf00287192b4ff6))
* model Behaviors v1 ([#765](https://github.com/loopingz/webda.io/issues/765)) ([5053245](https://github.com/loopingz/webda.io/commit/5053245440a60318f06fb9aecacf8113c31262a8))
* move to node 22 ([21daf46](https://github.com/loopingz/webda.io/commit/21daf46c54d4e3912ad1b545e1ce89b9a6a84c35))
* move to pnpm and disable many modules for now ([ea953b7](https://github.com/loopingz/webda.io/commit/ea953b7faaa47d70bc8136b39e9a3d3336655214))
* move to ServiceName ([a545a03](https://github.com/loopingz/webda.io/commit/a545a03f166b3f27088ef2d8e3fc40c56f5813b8))
* operation return values, HttpServer routing, and models fixes ([#754](https://github.com/loopingz/webda.io/issues/754)) ([0779301](https://github.com/loopingz/webda.io/commit/0779301fbcf066dcac1362396842b9aae65b6e59))
* operations system — decouple operations from transport ([#753](https://github.com/loopingz/webda.io/issues/753)) ([54f3151](https://github.com/loopingz/webda.io/commit/54f3151686b9115221790e90c3ee723fb0b8c873))
* **postgres:** pubsub + queue services and migrate Store to current core API ([#774](https://github.com/loopingz/webda.io/issues/774)) ([408e229](https://github.com/loopingz/webda.io/commit/408e22983861607dd1d3ef6918cd53e8e27915d1))
* remove expose for Store ([c8a36b1](https://github.com/loopingz/webda.io/commit/c8a36b19c81b830e9c03195388b402e53f987e6e))
* remove node 18 support ([44e7de2](https://github.com/loopingz/webda.io/commit/44e7de29fbc40df9cfb9a707f58bc08d421a3ac1))
* Repository typed events, consumer migration + API positioning (PR 2+3 of 3) ([#777](https://github.com/loopingz/webda.io/issues/777)) ([70b0a75](https://github.com/loopingz/webda.io/commit/70b0a755fbeb430297cc161777a41acc2f8db14b))
* **rest:** add 201 - Created http code for creation ([#680](https://github.com/loopingz/webda.io/issues/680)) ([5db4dda](https://github.com/loopingz/webda.io/commit/5db4ddab838a25dc49bddd1705357187e2049a6c))
* router auto-instantiation, request routing, and --watch mode ([#747](https://github.com/loopingz/webda.io/issues/747)) ([5cc4a19](https://github.com/loopingz/webda.io/commit/5cc4a1913355a856362e6c58755f37e4d2d5229c))
* service capabilities and CLI commands system ([#743](https://github.com/loopingz/webda.io/issues/743)) ([ae2897c](https://github.com/loopingz/webda.io/commit/ae2897c85894bfa3f28c20f8341e13ee95b82cbc))
* test allow dynamic configuration in TestApplication ([3af8187](https://github.com/loopingz/webda.io/commit/3af8187ba6179e19c9db261f81075a86d09e0cc9))
* update watchers on service parameter on update ([f3417d7](https://github.com/loopingz/webda.io/commit/f3417d7004babaa6718012a68383bf19301a85fa))
* use AsyncLocalStorage for Context ([0df77c8](https://github.com/loopingz/webda.io/commit/0df77c86e366afedd92da51fea52d2f122cd69b8))
* WebdaQLString&lt;T&gt; branded type + ts-plugin compile-time validator ([#772](https://github.com/loopingz/webda.io/issues/772)) ([f0c14c1](https://github.com/loopingz/webda.io/commit/f0c14c1d5511b6f5e4f52633a23b3d2fe07b86c1))
* **workout,core:** keep piped CLI output clean ([e92bd22](https://github.com/loopingz/webda.io/commit/e92bd2251c52da0c8c3fb7bd670b074ff5a8ec95))


### Bug Fixes

* add cli in core ([814a599](https://github.com/loopingz/webda.io/commit/814a599ee263fa85e2b8c38a2c6cd5563a1fa995))
* add index.ts for @webda/models ([a2ed938](https://github.com/loopingz/webda.io/commit/a2ed938e67beb841fa2a7e1a95b85f9d901bb374))
* add missing types for Mailer service ([bcdb6fc](https://github.com/loopingz/webda.io/commit/bcdb6fc93a56c69e14cfd4d432e68d70cb503cdf))
* auto generated uuid ([25a7a28](https://github.com/loopingz/webda.io/commit/25a7a2849ae381e4e7538a1d5b14b5e9d3397ffe))
* buffer types ([1d4fb31](https://github.com/loopingz/webda.io/commit/1d4fb318ff491713cda15f3bf7d302602d16b5d9))
* compiler metadata, CLI commands, cron/async hooks and long-running command lifecycle ([#785](https://github.com/loopingz/webda.io/issues/785)) ([0515715](https://github.com/loopingz/webda.io/commit/05157157c9f52af3c8df720f6630053cd2dc8b98))
* **compiler:** make webdac code a working migration tool ([578ca7b](https://github.com/loopingz/webda.io/commit/578ca7b5243701a4ba1d9a9685c38b2f89ac27ed))
* **core:** answer unmatched routes with a 404 error body; blog root opens the admin UI ([dfbb75a](https://github.com/loopingz/webda.io/commit/dfbb75a95c4d6b1f49c6672f3bb35d5b77405173))
* **core:** call super() first and unconditionally in Binary ([65c7da0](https://github.com/loopingz/webda.io/commit/65c7da05fbfd727ad6694d973f3d60eb6c88e895))
* **core:** don't JSON-parse multipart request bodies ([6d5f61f](https://github.com/loopingz/webda.io/commit/6d5f61fd4cd6cc4546c6adb55256c5498aeda2f0))
* **core:** make audit read operations opt-in and record the saved key on Create ([f1b25f5](https://github.com/loopingz/webda.io/commit/f1b25f571e58ddf514c2ff0b2b67cdd347e52ec0))
* **core:** per-application DomainService schemas and AuditService unsubscribe ([ddddfcb](https://github.com/loopingz/webda.io/commit/ddddfcbf9186447d969b3b3ac9bdccbcca2f863f))
* **core:** redirect plain HTTP to https on a TLS port ([17f6262](https://github.com/loopingz/webda.io/commit/17f62620fd166c612a4b3cdb6101fc3811cfa82a))
* **core:** resolve type error in setModelMetadata for Ancestors/Subclasses ([152d044](https://github.com/loopingz/webda.io/commit/152d0441a6bde2cbc4c6ef29b19c58a8a03bc54c))
* **core:** route on the uri relative to the HttpContext prefix ([7da5ab9](https://github.com/loopingz/webda.io/commit/7da5ab9b474940fd983aaea5c422490d476bbb7f))
* **core:** serve ResourceService folders under their trailing slash ([53b3dc3](https://github.com/loopingz/webda.io/commit/53b3dc38b6f8145b5e30cfcae2809c31c3621f2d))
* **core:** stop subclasses inheriting a registered modda's configuration factories ([31780a0](https://github.com/loopingz/webda.io/commit/31780a069aa887e9c77c6674d072c48a5e9fce03))
* enforce strict mode on @webda/models ([8a6f2c4](https://github.com/loopingz/webda.io/commit/8a6f2c40244c76829d0f277e05400a4b56792029))
* interactive logger ([8c30ee9](https://github.com/loopingz/webda.io/commit/8c30ee9f9dd5c40fba149fa0cadba54e1239db81))
* MemoryQueue wait if no message available ([57d4bd8](https://github.com/loopingz/webda.io/commit/57d4bd834a8dcaa6f33f052c5e315079a58ffcce))
* move to nodenext module and update Inject annotation ([d7d85e4](https://github.com/loopingz/webda.io/commit/d7d85e4dc2a73fce5e63429c02663d980515b667))
* non passing application ([7cd75e5](https://github.com/loopingz/webda.io/commit/7cd75e5a95824a4eab1f3ac73e5fe0f56778b0e3))
* post-migration follow-ups (store create uuid, LambdaServer stage, drop workarounds) ([#784](https://github.com/loopingz/webda.io/issues/784)) ([7eead4d](https://github.com/loopingz/webda.io/commit/7eead4d71152c19abaa834817b8bf4a7f89818d1))
* **ResourceService:** ensure we do not serve . files ([#678](https://github.com/loopingz/webda.io/issues/678)) ([8abbcda](https://github.com/loopingz/webda.io/commit/8abbcdae988f0ca3d6ecc1f70b4c6dee7f17002a))
* **rest,debug:** give model PATCH its own OpenAPI operation and URL ([f3161b1](https://github.com/loopingz/webda.io/commit/f3161b1fc562e03408f7f93658fab99c9c3ec53f))
* **rest:** give model action routes their operationId ([87fd523](https://github.com/loopingz/webda.io/commit/87fd523a14dbaec4f9dba896f7007e85f789ffe3))
* **rest:** match routes without a query template on the path alone ([0f8c689](https://github.com/loopingz/webda.io/commit/0f8c6890987a1f1a22384f0b4d87be41eff291bd))
* state and method override ([90b7725](https://github.com/loopingz/webda.io/commit/90b7725bf62d95b456e1ab850ca08069efd4c40e))
* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))
* update Binary service ([282fcb1](https://github.com/loopingz/webda.io/commit/282fcb12d20428d1bca36b410ee78c6a6b6f2a80))
* update repository to use StorableClass ([f79fc19](https://github.com/loopingz/webda.io/commit/f79fc198bf176ca5baa224ad1c3aab83b5cf9144))


### Miscellaneous Chores

* delete @webda/schema ([1fbd1a4](https://github.com/loopingz/webda.io/commit/1fbd1a4343cb24be639e35c776129e8fec78e379))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-beta.3
    * @webda/decorators bumped to 4.0.0-beta.3
    * @webda/models bumped to 4.0.0-beta.3
    * @webda/ql bumped to 4.0.0-beta.3
    * @webda/utils bumped to 4.0.0-beta.3
    * @webda/workout bumped to 4.0.0-beta.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.3
    * @webda/test bumped to 4.0.0-beta.3
    * @webda/tsc-esm bumped to 4.0.0-beta.3

## [4.0.0-beta.1](https://github.com/loopingz/webda.io/compare/core-v3.16.0...core-v4.0.0-beta.1) (2024-08-14)


### ⚠ BREAKING CHANGES

* update StorageFinder to use promises to allow GCS/S3

### Features

* add iterate method definition ([88e0b98](https://github.com/loopingz/webda.io/commit/88e0b982c77eca2ab567da2bc1779da94755f87c))
* separate WebdaQL module ([69beabb](https://github.com/loopingz/webda.io/commit/69beabb0d1715ab81636338509539ade89c07c6a))
* update StorageFinder to use promises to allow GCS/S3 ([6f36aec](https://github.com/loopingz/webda.io/commit/6f36aecffbdd080a92840be5e3a949c91e3281c8))


### Bug Fixes

* add cache-control headers by default ([70c040e](https://github.com/loopingz/webda.io/commit/70c040ed663f3ddd4a7f360d0b26991d4415f2f1))
* prometheus missing export and additional close ([1e17465](https://github.com/loopingz/webda.io/commit/1e17465928bc9edffc7ad824de5a63d779f6a2a0))
* pubsub queue abusive close ([33ccadc](https://github.com/loopingz/webda.io/commit/33ccadcd630e6de84b00745cb48012231f3d69bd))


### Miscellaneous Chores

* prepare version for 4.0 ([24e8e78](https://github.com/loopingz/webda.io/commit/24e8e789b8e4ac2364ac0d1669b115237ff4be6d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/workout bumped from ^3.2.0 to ^4.0.0-beta.1
    * @webda/ql bumped from ^3.999.0 to ^4.0.0-beta.1
  * devDependencies
    * @webda/tsc-esm bumped from ^1.3.0 to ^4.0.0-beta.1

## [3.16.0](https://github.com/loopingz/webda.io/compare/core-v3.15.1...core-v3.16.0) (2024-07-16)


### Features

* **cloudevents:** add module ([562f4a9](https://github.com/loopingz/webda.io/commit/562f4a929e6cb3931a07d9db23d3e1b596272d16))


### Bug Fixes

* **core:** filequeue node 22 lock ([266eb8a](https://github.com/loopingz/webda.io/commit/266eb8a197f660f16026f69591e19e2a5b2a0856))

## [3.15.1](https://github.com/loopingz/webda.io/compare/core-v3.15.0...core-v3.15.1) (2024-05-19)


### Bug Fixes

* update in otel and json-schema-generator ([c1d9866](https://github.com/loopingz/webda.io/commit/c1d9866ffc6717b622c4e4d72682ef91dc187a12))

## [3.15.0](https://github.com/loopingz/webda.io/compare/core-v3.14.0...core-v3.15.0) (2024-04-12)


### Features

* update store to model ([#577](https://github.com/loopingz/webda.io/issues/577)) ([018d096](https://github.com/loopingz/webda.io/commit/018d0969ce83b9a1e8346a9ef5df9857573adb3e))
* update to latest otel ([db00927](https://github.com/loopingz/webda.io/commit/db00927fa3bc442b21aac2a970b0da33b6c845b6))


### Bug Fixes

* WebdaQL prepend with limit and offset ([55cb37a](https://github.com/loopingz/webda.io/commit/55cb37a233fa582c24a53171ce9a035480defe8e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/workout bumped from ^3.1.3 to ^3.2.0

## [3.14.0](https://github.com/loopingz/webda.io/compare/core-v3.13.2...core-v3.14.0) (2024-02-04)


### Features

* **postgres:** add option to create views for each models ([1830dc4](https://github.com/loopingz/webda.io/commit/1830dc43e76626ca8832b83548034acbff79e73b))


### Bug Fixes

* **core:** plurals with s ending name ([b643003](https://github.com/loopingz/webda.io/commit/b64300360bbe07adf65203997ce86d6bc38279cf))

## [3.13.2](https://github.com/loopingz/webda.io/compare/core-v3.13.1...core-v3.13.2) (2024-01-22)

### Bug Fixes

- numeric equals on postgres ([75f5e36](https://github.com/loopingz/webda.io/commit/75f5e36e1517a29f99c99e7e4af0e4d5da9ba8bd))

## [3.13.1](https://github.com/loopingz/webda.io/compare/core-v3.13.0...core-v3.13.1) (2024-01-16)

### Bug Fixes

- registerInteruptableProcess before Core.get() exists ([0b9cbcb](https://github.com/loopingz/webda.io/commit/0b9cbcb87ab03316ad78c3ef3be89baaae4d92f7))

## [3.13.0](https://github.com/loopingz/webda.io/compare/core-v3.12.0...core-v3.13.0) (2024-01-16)

### Features

- add service client event option ([cf68e7f](https://github.com/loopingz/webda.io/commit/cf68e7fa59ec26fc4e49ff593a6de4f53ea029c4))

### Bug Fixes

- clean cancel on SIGINT ([90c8627](https://github.com/loopingz/webda.io/commit/90c862701bc2e17ff2f513c0a0e98af5aa8fc883))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @webda/workout bumped from ^3.1.2 to ^3.1.3
  - devDependencies
    - @webda/tsc-esm bumped from ^1.2.0 to ^1.3.0

## [3.12.0](https://github.com/loopingz/webda.io/compare/core-v3.11.2...core-v3.12.0) (2024-01-09)

### Features

- add a PartialValidator for query ([1ef8dea](https://github.com/loopingz/webda.io/commit/1ef8dea2b6e96ee007ed278267e21d3e9e0ff41a))
- add Aggregation for subscriptions and event listener subscriptions ([8bca3ce](https://github.com/loopingz/webda.io/commit/8bca3cebd45e3d91355bf3d862abab93d3be14b4))
- add encrypter and configuration encryption ([b53611c](https://github.com/loopingz/webda.io/commit/b53611cf9c18838b250e732a14a77224abca484d))
- add metrics to pubsub and update store for cache update ([5c6e196](https://github.com/loopingz/webda.io/commit/5c6e19619e00478baa332d8db1496ad0b8eb0cf9))
- add mutations on graphql ([fa3d647](https://github.com/loopingz/webda.io/commit/fa3d647eea8883ecf20bfd4d947f3f99ad05a0f3))
- add subscription system ([b4f625c](https://github.com/loopingz/webda.io/commit/b4f625c44a306f57c7cc44b3aae805b1e6537c52))
- make CoreModel class fully compatible with EventEmitter ([76c3b9b](https://github.com/loopingz/webda.io/commit/76c3b9b16a855a15008e9afe1ff0b8c7ea47ebb3))
- move ProxyService to runtime ([#342](https://github.com/loopingz/webda.io/issues/342)) ([a95a797](https://github.com/loopingz/webda.io/commit/a95a7977ed4e35b0f475fd3cb0648ae5a0c5cc75))
- move some services from @webda/core to @webda/runtime ([#342](https://github.com/loopingz/webda.io/issues/342)) ([bf78ca9](https://github.com/loopingz/webda.io/commit/bf78ca90aadce5b92bc90986beeae3d6543631da))
- use MemoryStore cache by default on all store ([85c9288](https://github.com/loopingz/webda.io/commit/85c92884736e5955ed749ca61361eb8e3f1b6bfc))

### Bug Fixes

- &gt; &lt; characters in query were sanitized ([ea19364](https://github.com/loopingz/webda.io/commit/ea193646b7603ec786413ccd74316127f2badc84))
- append condition to query ([4c0e3fc](https://github.com/loopingz/webda.io/commit/4c0e3fc08a779c1b4c72ffa8472595cc35f85b6b))
- ASC/DESC in ORDER BY query with prepended condition ([1903a12](https://github.com/loopingz/webda.io/commit/1903a126688615efb7f7ea3c66342827116e2267))
- cache sync ([0475815](https://github.com/loopingz/webda.io/commit/047581528891dbb35f9904bad367e5e4d6e3a116))
- dynamodb scan query splice bad result ([5c3d657](https://github.com/loopingz/webda.io/commit/5c3d6575191d481dedd2365407eb6fc47f223bd5))
- getMetrics ensure service name is included ([00881b7](https://github.com/loopingz/webda.io/commit/00881b7f08da6cabce4f617cf9a692db6a230af8))
- NotEnumerable properties should not be in schema ([cb9e4ac](https://github.com/loopingz/webda.io/commit/cb9e4ace3053750e9ab3bfe5443d2cde577d6676))
- **test:** store metric now have the service name ([12baed4](https://github.com/loopingz/webda.io/commit/12baed4a8525278f401299989111fec552f2363a))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @webda/workout bumped from ^3.1.1 to ^3.1.2
  - devDependencies
    - @webda/tsc-esm bumped from ^1.1.1 to ^1.2.0

## [3.11.2](https://github.com/loopingz/webda.io/compare/core-v3.11.1...core-v3.11.2) (2023-12-05)

### Bug Fixes

- Action override in subclass ([113f5a6](https://github.com/loopingz/webda.io/commit/113f5a60907f3e6dcea31bf82e0f476fe3b2d085))
- named action execution ([931f4b2](https://github.com/loopingz/webda.io/commit/931f4b2e3362d947fa0ec379a4331b13be2a6db2))

## [3.11.1](https://github.com/loopingz/webda.io/compare/core-v3.11.0...core-v3.11.1) (2023-12-04)

### Bug Fixes

- allow Binaries to define metadata and metadata schema ([2001b1e](https://github.com/loopingz/webda.io/commit/2001b1e9a43b415a25e9e7726e94d351d1749e51))
- FileUtils.walk wrong depth limit ([9e6ce51](https://github.com/loopingz/webda.io/commit/9e6ce5181b0cd2533077253966ed80d6363d91ba))

## [3.11.0](https://github.com/loopingz/webda.io/compare/core-v3.10.0...core-v3.11.0) (2023-11-30)

### Features

- add ndjson streams and stream persistence for big MemoryStore ([d283948](https://github.com/loopingz/webda.io/commit/d2839481c4b8b28bf7c0f758a1ca2515517d960a))

### Bug Fixes

- **tsc-esm:** node module import rewrite .js ([e4a15ae](https://github.com/loopingz/webda.io/commit/e4a15ae90a761620520cb890fa5a9121415c453b))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @webda/workout bumped from ^3.1.0 to ^3.1.1
  - devDependencies
    - @webda/tsc-esm bumped from ^1.1.0 to ^1.1.1

## [3.10.0](https://github.com/loopingz/webda.io/compare/core-v3.9.1...core-v3.10.0) (2023-11-29)

### Features

- add a setModelStore to force model store ([5354f46](https://github.com/loopingz/webda.io/commit/5354f4686fd93f3e573d7b6209f3b38ffce06073))
- add action input validation and openapi definition ([fc0e28c](https://github.com/loopingz/webda.io/commit/fc0e28c30f3ca5866f4accad2ad8be0e2374d2b5))
- add util registerModel in test ([059eee8](https://github.com/loopingz/webda.io/commit/059eee88f69821c9278a85ea9623883f57bfabf0))
- allow to get routes from router ([dcdbd74](https://github.com/loopingz/webda.io/commit/dcdbd74d67abd1f52189ae647c1cdc63c0753661))
- allow to specify action name in @Action ([ed1429f](https://github.com/loopingz/webda.io/commit/ed1429fe39a9e2c8340984a0b231c44464b4204a))
- async module use AsyncAction model directly ([862d051](https://github.com/loopingz/webda.io/commit/862d0510f0104386459e51f80ef2650f64bdaa67))
- compress MemoryStore persistence and handle .gz in FileUtils.save/load ([997e11b](https://github.com/loopingz/webda.io/commit/997e11b04661f3dd14ab68c568ff6d103df7572f))
- manage all models by default for a BinaryService ([c3524da](https://github.com/loopingz/webda.io/commit/c3524daf10e237070d613d8e6dd1a2b222752def))
- speed up test by cache unpackedapplication.load ([242ee04](https://github.com/loopingz/webda.io/commit/242ee0460088b2d4b7ddd87e1906aa2f682e9ab4))

### Bug Fixes

- graphql any[] type replaced by string[] ([c3ffe20](https://github.com/loopingz/webda.io/commit/c3ffe20a63c193b886345f7a4a73773f112fa747))

## [3.9.1](https://github.com/loopingz/webda.io/compare/core-v3.9.0...core-v3.9.1) (2023-11-22)

### Bug Fixes

- add more explicit message for ValidationError ([9cf3d64](https://github.com/loopingz/webda.io/commit/9cf3d64d9fc9ed14dcbc194a3e0a28d9230d1311))
- organize imports ([0326b4b](https://github.com/loopingz/webda.io/commit/0326b4b973a307b91cb619a3ec79382bf7f8d101))

## [3.9.0](https://github.com/loopingz/webda.io/compare/core-v3.8.1...core-v3.9.0) (2023-11-18)

### Features

- add a BinaryModel for big json ([7849fac](https://github.com/loopingz/webda.io/commit/7849facb86118ee1d2eb19fc0479ba1ea769901f))
- allow return of async function for StoreMigration ([baebc5f](https://github.com/loopingz/webda.io/commit/baebc5fe781a5030b73059a53a4e39ad2b4dcc6e))

### Bug Fixes

- avoid exposing OpenAPI root if not defined ([e525412](https://github.com/loopingz/webda.io/commit/e52541277f7e6e2d3a9f0974ea0c2ab46492435c))
- links with ** prefix misplaced with \_** by escapeName ([6a5a8b9](https://github.com/loopingz/webda.io/commit/6a5a8b91ae9e02d65b0a8db6c3647d5108de104f))

## [3.8.1](https://github.com/loopingz/webda.io/compare/core-v3.8.0...core-v3.8.1) (2023-11-15)

### Bug Fixes

- getGraph case insensitive ([a35ea49](https://github.com/loopingz/webda.io/commit/a35ea49ad5f0e676f0c483ae2a23ab90fe0c4315))

## [3.8.0](https://github.com/loopingz/webda.io/compare/core-v3.7.0...core-v3.8.0) (2023-11-14)

### Features

- add otel module ([1841c28](https://github.com/loopingz/webda.io/commit/1841c28ab6225f6e2df3068f6869f1487b470d52))

## [3.7.0](https://github.com/loopingz/webda.io/compare/core-v3.6.0...core-v3.7.0) (2023-11-12)

### Features

- add an isEmpty method for Binary ([daf5832](https://github.com/loopingz/webda.io/commit/daf5832f4ca8b867eff1669e455f9761f1a15834))
- add CoreModel listeners system ([977dd9d](https://github.com/loopingz/webda.io/commit/977dd9d8a04f5b3e6d19f09f8755277b26242a18))
- add execute/wait method to Throttler ([b6cd66b](https://github.com/loopingz/webda.io/commit/b6cd66b49cc051f1eec085542fa4cf76f822f19f))
- add iterate generator methods ([ff45183](https://github.com/loopingz/webda.io/commit/ff45183625bdce480f396f88f594fe196415d3da))
- drop node16 as it is EOL ([a6b795a](https://github.com/loopingz/webda.io/commit/a6b795a76e5089a0cf81269c49e00131bc17c1a9))
- modelmapper service ([e5eee5f](https://github.com/loopingz/webda.io/commit/e5eee5f9c79f513a6bd9efe2e464c4491ac6924b))
- RESTDomainService: add the url info retriever on Binaries ([13fe77c](https://github.com/loopingz/webda.io/commit/13fe77ccd0082432ea79ec9b7c32ac261cebeb01))
- Store: add additionalModels to compose models in store ([e0f1d69](https://github.com/loopingz/webda.io/commit/e0f1d69c7a1302c9df1ea2fa365e422b141c0d89))
- Throttler add a static method ([dd5178e](https://github.com/loopingz/webda.io/commit/dd5178e385bd970ab0e36a6f4ecb6dd63b438bc2))

### Bug Fixes

- BinaryFile: fallback on originalname if name is not present ([245a24b](https://github.com/loopingz/webda.io/commit/245a24b97963d51c2b5085fa29c5b54e40bf46d4))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @webda/workout bumped from ^3.0.4 to ^3.1.0
  - devDependencies
    - @webda/tsc-esm bumped from ^1.0.6 to ^1.1.0

## [3.6.0](https://github.com/loopingz/webda.io/compare/core-v3.5.0...core-v3.6.0) (2023-10-07)

### Features

- add isGlobal to Context ([6423ba7](https://github.com/loopingz/webda.io/commit/6423ba7a23e96c6132ca468074e5e6fdd66d71ce))
- add stop function for service ([c4fb0ec](https://github.com/loopingz/webda.io/commit/c4fb0ec6cc1b1ee49105193cedad32538742113a))
- allow context propagation in linked model ([e84df9a](https://github.com/loopingz/webda.io/commit/e84df9a7435db40d56d498b624d5f71e9f2d0ebe))

### Bug Fixes

- display help command ([3d0b790](https://github.com/loopingz/webda.io/commit/3d0b79090f1fc23e3d02a7e7b0c3ce023f85f586))
- domainservice model actions ([48a899a](https://github.com/loopingz/webda.io/commit/48a899adac3c81a611702defccee4871a7941df7))
- remove completely the \_ prefix of action method ([3530b60](https://github.com/loopingz/webda.io/commit/3530b60fe51ee3f913b71801009dbace2b68188d))
- setContext on undefined reference ([030db1b](https://github.com/loopingz/webda.io/commit/030db1bc6166a8d18248d304b6bf3bf988e8a9f7))
- write on flushed header ([2d1ef2e](https://github.com/loopingz/webda.io/commit/2d1ef2e59d3809e5c1dbe82b5312e31fb2015eca))

## [3.5.0](https://github.com/loopingz/webda.io/compare/core-v3.4.0...core-v3.5.0) (2023-10-04)

### Features

- add absolute url when prefix is in use for Router ([8ea07f7](https://github.com/loopingz/webda.io/commit/8ea07f7f66a09ebf95a79a9edea2cef2dc399128))
- add more cases to transformName for RESTDomainService ([b1071f2](https://github.com/loopingz/webda.io/commit/b1071f20157932ccbd4e0150791300f624a6e25c))
- ensure YAMLUtils.parse can handle multiple documents ([11061f9](https://github.com/loopingz/webda.io/commit/11061f92c0e91e8c80f92027392942eb0ed2b810))

### Bug Fixes

- . route on / url service ([426ec2a](https://github.com/loopingz/webda.io/commit/426ec2a386ca409c581827a294e11af09536cf65))
- default toLowerCase for k8s resources name ([aaa0d58](https://github.com/loopingz/webda.io/commit/aaa0d5844f12532d2eb3a5813968a730deb4d4d0))
- display of double import warning ([c55f2d8](https://github.com/loopingz/webda.io/commit/c55f2d83f75143a24a6af2035d82b6c593e0014f))
- ensure a / exists before root collection for RESTDomainService ([555782e](https://github.com/loopingz/webda.io/commit/555782e4c8bd5f2a43cff4e7ee447a64e2982cd1))
- machineIdSync catch error ([7a29f5c](https://github.com/loopingz/webda.io/commit/7a29f5c548e4db50f3bebc5b8e248ddfaf485dad))
- set devMode prior to initialization ([cb62746](https://github.com/loopingz/webda.io/commit/cb627464a23c9f0741a2353654f30b700676823c))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @webda/workout bumped from ^3.0.3 to ^3.0.4

## [3.4.0](https://github.com/loopingz/webda.io/compare/core-v3.3.0...core-v3.4.0) (2023-09-07)

### Features

- add swagger-ui for dev ([a6adb77](https://github.com/loopingz/webda.io/commit/a6adb77fcfb38c6e6398d2404a9351d8871a0dc9))

### Bug Fixes

- DomainService collection query ([6f81d7c](https://github.com/loopingz/webda.io/commit/6f81d7c10ab2d554c3c309fdca4063b3db83c2f1))
- query parameters on collection for DomainService ([ef6d18d](https://github.com/loopingz/webda.io/commit/ef6d18d8283d789fceb278d1a969eb49db061d0b))
- query SubExpression only ([36bccd7](https://github.com/loopingz/webda.io/commit/36bccd7992f4260a6f27ad15388f5f0c320d4dec))

## [3.3.0](https://github.com/loopingz/webda.io/compare/core-v3.2.2...core-v3.3.0) (2023-08-30)

### Features

- allow no domain on cookie to default on domain only ([308fa49](https://github.com/loopingz/webda.io/commit/308fa493e3f2e813d919f1375839302512eb7969))

### Bug Fixes

- beans local configuration without config declaration ([5186555](https://github.com/loopingz/webda.io/commit/5186555a5d5318e750ea585ca90ea693a41db47e))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @webda/workout bumped from ^3.0.2 to ^3.0.3
  - devDependencies
    - @webda/tsc-esm bumped from ^1.0.5 to ^1.0.6

## [3.2.2](https://github.com/loopingz/webda.io/compare/core-v3.2.1...core-v3.2.2) (2023-07-19)

### Bug Fixes

- allow no resolution for symlink to fix aspect_build_js all symlink ([a6a97ad](https://github.com/loopingz/webda.io/commit/a6a97ad4ada88b83b8c32ab2ef40e6482944b333))
- make values optional to allow downward compatibility ([c0fec4f](https://github.com/loopingz/webda.io/commit/c0fec4fb21dba5e6c97f3ff87e15bf0abf2334bc))

## [3.2.1](https://github.com/loopingz/webda.io/compare/core-v3.2.0...core-v3.2.1) (2023-07-08)

### Bug Fixes

- keep symlink path with folder symlinked ([bd3d7b5](https://github.com/loopingz/webda.io/commit/bd3d7b59d4a22d3e5e26b24532214ee62505098a))
- relax version condition between @webda/shell and @webda/core ([b634574](https://github.com/loopingz/webda.io/commit/b6345743ea5ea0ef66615d7e1ae3bca4c8610122))

## [3.2.0](https://github.com/loopingz/webda.io/compare/core-v3.1.2...core-v3.2.0) (2023-07-07)

### Features

- add a Webda.UpdateContextRoute to be able to alter router decision ([22463f9](https://github.com/loopingz/webda.io/commit/22463f9b12a25cbee124184df0243d8ab7bf706d))
- add regexp validator utility classes ([b71f1ca](https://github.com/loopingz/webda.io/commit/b71f1ca37ac3602675de21341ac843833d6eaf63))

### Bug Fixes

- ignore any .folder in node_modules for pnpm and nx ([ebe7f81](https://github.com/loopingz/webda.io/commit/ebe7f81e19d27f5a8bed27e040a18c2925fe5e27))

## [3.1.2](https://github.com/loopingz/webda.io/compare/core-v3.1.1...core-v3.1.2) (2023-07-01)

### Bug Fixes

- allow to specify a machine id ([#413](https://github.com/loopingz/webda.io/issues/413)) ([fa24d8e](https://github.com/loopingz/webda.io/commit/fa24d8ec00340903e180ba16dc7dbf5765430d21))

## [3.1.1](https://github.com/loopingz/webda.io/compare/core-v3.1.0...core-v3.1.1) (2023-06-30)

### Bug Fixes

- add explicit dependencies declaration ([#411](https://github.com/loopingz/webda.io/issues/411)) ([4d8cbae](https://github.com/loopingz/webda.io/commit/4d8cbae4d6d31b62df98832591bc97ca77ae6a69))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @webda/workout bumped from ^3.0.1 to ^3.0.2
  - devDependencies
    - @webda/tsc-esm bumped from ^1.0.4 to ^1.0.5

## [3.1.0](https://github.com/loopingz/webda.io/compare/core-v3.0.2...core-v3.1.0) (2023-06-30)

### Features

- add WS proxy system ([fdc394d](https://github.com/loopingz/webda.io/commit/fdc394de666d74e9130d29fb6d4ddd67b650430f))
- allow usage of lowercase log level ([6e8efdb](https://github.com/loopingz/webda.io/commit/6e8efdbbdfee1cbe1bcb04e9daf17a4aab89ae1f))

### Bug Fixes

- @types/ws version ([f63b002](https://github.com/loopingz/webda.io/commit/f63b0025b72f96f4282fbd30232f02164134ed5e))
- force file format with JSON/YAMLUtils.saveFile ([d629ad6](https://github.com/loopingz/webda.io/commit/d629ad6ac62ae059cdec9700a48813d489316325))
- improve error message for unsupported diagrams ([03238b0](https://github.com/loopingz/webda.io/commit/03238b072ad3525ed463212fc77463f958259f90))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @webda/workout bumped from ^3.0.0 to ^3.0.1
  - devDependencies
    - @webda/tsc-esm bumped from ^1.0.3 to ^1.0.4

## [1.0.1](https://github.com/loopingz/webda.io/compare/@webda/core@1.0.0...@webda/core@1.0.1) (2021-03-18)

**Note:** Version bump only for package @webda/core

# 1.0.0-beta.0 (2019-08-21)

### Bug Fixes

- code smell ([af4f211](https://github.com/loopingz/webda/commit/af4f211))
- move away from checkCSRF to checkRequest ([84a9265](https://github.com/loopingz/webda/commit/84a9265))
- resolved routes issue within test ([62b41f2](https://github.com/loopingz/webda/commit/62b41f2))
- update all packages to use the new scope [@webda](https://github.com/webda) ([6acc1d5](https://github.com/loopingz/webda/commit/6acc1d5))
- update imports ([7896f0c](https://github.com/loopingz/webda/commit/7896f0c))

### Features

- new versioning system ([27ab549](https://github.com/loopingz/webda/commit/27ab549))

### BREAKING CHANGES

- need to update as CorsFilter is not exported anymore
- new v1.0.0

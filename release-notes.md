:robot: I have created a release *beep* *boop*
---


<details><summary>amqp: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/amqp-v4.0.0-rc.2...amqp-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Bug Fixes

* **amqp,async:** safe reconnection, dead-letter queues and schedulers that launch once ([#1414](https://github.com/loopingz/webda.io/issues/1414)) ([01d5b5c](https://github.com/loopingz/webda.io/commit/01d5b5ca63261ec82f7703dc3c355aecc44940fb))
* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,gcp,fs,async,amqp:** consumers and crons finish their work on stop, atomic FileQueue locks, Pub/Sub errors ([#1443](https://github.com/loopingz/webda.io/issues/1443)) ([34fc763](https://github.com/loopingz/webda.io/commit/34fc7639b4db2d688a9a44750b5282d6d2ea4c2c))
* **core,workflow,gcp,amqp,async:** default services with a boot cache, one stop contract for consumers ([#1446](https://github.com/loopingz/webda.io/issues/1446)) ([5856b75](https://github.com/loopingz/webda.io/commit/5856b75cae68692b8a5fc591531a4a60b1d50866))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **gcp,async,amqp,fs,core:** give failed messages back, relaunch stuck actions, check dead-letter queues ([#1434](https://github.com/loopingz/webda.io/issues/1434)) ([635bc66](https://github.com/loopingz/webda.io/commit/635bc661c2f28376e97bce0508e50cc4d6fc2e07))
* review findings before rc3 (operation results, configuration, dry run, AMQP, scheduler, masking, Hawk, docs) ([#1409](https://github.com/loopingz/webda.io/issues/1409)) ([a31391b](https://github.com/loopingz/webda.io/commit/a31391bcfe61d648f791ad9c49fdaf2f2782265c))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/bench bumped to 4.0.0-rc.3
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>async: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/async-v4.0.0-rc.2...async-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **security:** website '*' no longer allows credentials; a regex: origin cannot use backreferences, lookaround nor word boundaries; OriginFilter and WebsiteOriginFilter are removed.
* **core:** await the listeners of the operation events and complete the audit entry ([#1394](https://github.com/loopingz/webda.io/issues/1394))
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **core,postgres,runtime:** `/ready` stays at 200 with `degraded: true` while the connection is lost, a NUL character is a 400, and each process has its own identifier in the cluster.
* **auth:** the pages that link an account through the login url add `link=1`, and a certificate needs an existing user.
* **async:** a custom runner that executes the jobs inside the worker returns `true` from `runsInWorker()`. Stop the workers of the previous version before the update.
* **runtime:** all the instances must share their keys and run this version: stop the ones of the earlier version first.
* **aws,async:** a function deployed without `webda aws package` must set `allowedLaunchServices`.
* **workout,core:** a value of the logs may be a marker, the next lines of a message start with ` |`, and the log files have the mode `0600`: set `mode` when another account reads them.
* **async:** a custom runner must sign with the new scheme and report one status after the other.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **core:** the API contracts of a model that declares the return type of its `toDTO()` or `toJSON()` follow it.
* **core:** refuse a request whose body cannot be read ([#1309](https://github.com/loopingz/webda.io/issues/1309))
* **core:** authorize an operation before reading its input ([#1311](https://github.com/loopingz/webda.io/issues/1311))
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* the `_` attributes of the framework models (`_user`, `_avatar`...) leave their Input schema and the `__` ones (`__profile`, `__data`...) their Input and Output schemas. The generated contracts (OpenAPI, gRPC) change accordingly.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* [@server](https://github.com/server)Only attributes, and annotations for the _ and __ prefixes ([#1261](https://github.com/loopingz/webda.io/issues/1261)) ([2101538](https://github.com/loopingz/webda.io/commit/2101538b1dbd599efea00c9ff49d6f0b1a0aa287))
* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** await the listeners of the operation events and complete the audit entry ([#1394](https://github.com/loopingz/webda.io/issues/1394)) ([464dc9e](https://github.com/loopingz/webda.io/commit/464dc9e959b590229f53211da724d68a0c3689f4))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))
* **workout,core:** remove credentials and personal data from the logs ([#1338](https://github.com/loopingz/webda.io/issues/1338)) ([6c7f53b](https://github.com/loopingz/webda.io/commit/6c7f53b0030dd73aaa493db8562fbcf1067c6ad4))


### Bug Fixes

* **amqp,async:** safe reconnection, dead-letter queues and schedulers that launch once ([#1414](https://github.com/loopingz/webda.io/issues/1414)) ([01d5b5c](https://github.com/loopingz/webda.io/commit/01d5b5ca63261ec82f7703dc3c355aecc44940fb))
* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **async:** keep the application's own operations in operations mode ([#1251](https://github.com/loopingz/webda.io/issues/1251)) ([0405448](https://github.com/loopingz/webda.io/commit/040544895cbee1c4f547404c73bddcc877abb305))
* **async:** only take the known keys of an entry of the operations file ([9384046](https://github.com/loopingz/webda.io/commit/9384046eee5efe3de1a092af05f3eacf9db6e415))
* **async:** run a queued job once and end the ones whose worker is lost ([#1374](https://github.com/loopingz/webda.io/issues/1374)) ([5fa1dd6](https://github.com/loopingz/webda.io/commit/5fa1dd649c0df7914a78e6b9f2a58961e3c9c95b))
* **async:** sign the job, the body and the time of a status report, once ([#1315](https://github.com/loopingz/webda.io/issues/1315)) ([e7b42bf](https://github.com/loopingz/webda.io/commit/e7b42bf24bba461705554fe02fdde6478f8dd9bc))
* **auth:** link an account only on request and refuse the deleted users ([#1373](https://github.com/loopingz/webda.io/issues/1373)) ([521d15f](https://github.com/loopingz/webda.io/commit/521d15f4e1210e76998b6c7de46d4cb07038fe20))
* **aws,async:** run only the services a Lambda function allows ([#1367](https://github.com/loopingz/webda.io/issues/1367)) ([100a32c](https://github.com/loopingz/webda.io/commit/100a32c0bfa8cfa728fdf59e34d45b472a063f77))
* **compiler:** export the access rules of the operations ([b5ce394](https://github.com/loopingz/webda.io/commit/b5ce394446f4a0cced1c62ebb2980aeb4e6f03ca))
* **compiler:** export the actions of an unmarked module for the system only ([34e64a7](https://github.com/loopingz/webda.io/commit/34e64a715ce06a406bb1445df2b69c4c878c04d2))
* **core,gcp,fs,async,amqp:** consumers and crons finish their work on stop, atomic FileQueue locks, Pub/Sub errors ([#1443](https://github.com/loopingz/webda.io/issues/1443)) ([34fc763](https://github.com/loopingz/webda.io/commit/34fc7639b4db2d688a9a44750b5282d6d2ea4c2c))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,offline,graphql,async:** one authorization per WebSocket call, sync keeps the error of an authorizer ([#1442](https://github.com/loopingz/webda.io/issues/1442)) ([74f90a6](https://github.com/loopingz/webda.io/commit/74f90a618aea7f662d33636dc81b99d146fa297a))
* **core,postgres,runtime:** recover each instance after a lost connection ([#1382](https://github.com/loopingz/webda.io/issues/1382)) ([dd0338d](https://github.com/loopingz/webda.io/commit/dd0338d6b3a513aa89a3214434f392f1e83a568b))
* **core,workflow,gcp,amqp,async:** default services with a boot cache, one stop contract for consumers ([#1446](https://github.com/loopingz/webda.io/issues/1446)) ([5856b75](https://github.com/loopingz/webda.io/commit/5856b75cae68692b8a5fc591531a4a60b1d50866))
* **core:** apply the access options of a model action ([#1295](https://github.com/loopingz/webda.io/issues/1295)) ([f2bfee6](https://github.com/loopingz/webda.io/commit/f2bfee6c7e609e903514f5d950f4803b4698e86d))
* **core:** authorize an operation before reading its input ([#1311](https://github.com/loopingz/webda.io/issues/1311)) ([4ef99e9](https://github.com/loopingz/webda.io/commit/4ef99e966d70f42f0c176978cc243f68fc261257))
* **core:** limit a client query to the attributes the model returns ([#1307](https://github.com/loopingz/webda.io/issues/1307)) ([17e6eb6](https://github.com/loopingz/webda.io/commit/17e6eb663ce47a9c6c0f97e75c290a40435deef3))
* **core:** refuse a request whose body cannot be read ([#1309](https://github.com/loopingz/webda.io/issues/1309)) ([ded409f](https://github.com/loopingz/webda.io/commit/ded409f55fe5cc6756c37f80f296c23b93ebd5bf))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **gcp,async,amqp,fs,core:** give failed messages back, relaunch stuck actions, check dead-letter queues ([#1434](https://github.com/loopingz/webda.io/issues/1434)) ([635bc66](https://github.com/loopingz/webda.io/commit/635bc661c2f28376e97bce0508e50cc4d6fc2e07))
* review findings before rc3 (operation results, configuration, dry run, AMQP, scheduler, masking, Hawk, docs) ([#1409](https://github.com/loopingz/webda.io/issues/1409)) ([a31391b](https://github.com/loopingz/webda.io/commit/a31391bcfe61d648f791ad9c49fdaf2f2782265c))
* **runtime:** sign the messages between the instances of a cluster ([#1368](https://github.com/loopingz/webda.io/issues/1368)) ([621c4c3](https://github.com/loopingz/webda.io/commit/621c4c3da2dbf84f6f3ef40dff9f92e55072b725))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))
* **security:** safe patterns, credentialed CORS, upload limits and the other review findings ([#1418](https://github.com/loopingz/webda.io/issues/1418)) ([787c604](https://github.com/loopingz/webda.io/commit/787c604c27041dcd0cb8441341810360c0b692a7))
* **utils,hawk,core,aws,gcp:** bound pattern matching, endpoints, password length and protected list items ([#1436](https://github.com/loopingz/webda.io/issues/1436)) ([bc70331](https://github.com/loopingz/webda.io/commit/bc70331a125e021f0fc44cd5ba56282468faba1b))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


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
</details>

<details><summary>auth: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/auth-v4.0.0-rc.2...auth-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **fs,fail2ban,auth,core:** CaptchaService.minScore has no default and requires a score when set.
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **auth,fail2ban:** with several instances, map both models to a store that they share. The failures counted before the upgrade are dropped.
* **core,auth:** an application with several authorities and a name as `identityField` does not start without `authorities`. The alias `""` keeps the accounts already linked.
* **oauth:** a custom login page must honour `prompt=login`, and the other redirect schemes go in `registrationRedirectPatterns`.
* **auth:** the pages that link an account through the login url add `link=1`, and a certificate needs an existing user.
* **iam:** the instances must share their Registry, and the requests are refused after 5 minutes without the store of the policies.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **core:** a link to a missing or unreadable object is a 400: list the exceptions in `getUnverifiedLinks()`. Add `"additionalProperties": true` to a hand-written schema that accepts unknown properties.
* **oidc,iam,auth:** give a `namespace` to each trusted issuer, rename the principals in the attachments and the conditions, the `deny` rules first, and rewrite the `allowedSubjects` that matched a part of the subject.
* **oauth,auth:** `issuer` is required on the `OAuthServer`, and `redirect_uri` on the OAuth providers, outside a loopback host. List `webda-cli` in `clients` to keep the device flow of the command line.
* **auth,hawk,ql:** `field != value` no longer returns the objects without the field: add `OR field IS NULL`. `User` has two more attributes, `getApiKey()` loses its cache parameter and `checkNonce()` returns a promise.
* **core,graphql,grpc,mcp:** a client with an access token must renew it and connect again. The authorizers are called again during a stream, with `renewal: true`, and a cleanup after the end of a session uses `runAsSystem`.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **auth,core:** the earlier versions cannot check a scrypt hash: start with `hashing: { "algorithm": "bcrypt" }` to be able to go back. A login older than `reauthMaxAge` gets `REAUTHENTICATION_REQUIRED`, and `User.email` is read-only for the clients.
* **stores:** a query without `LIMIT` returns 1,000 objects at most, an empty page is not always the last one, and a client query beyond the limits is a 400. The subclasses of `SQLRepository` and the SQL dialects have new signatures.
* **core:** stop every instance of the previous version before starting this one: it cannot read what this one writes. The `local` and `password` encrypters refuse their former format until `webda config encrypt --upgrade`.
* **core:** `RevokedAccess` needs a store that every instance shares, and a logout that cannot be recorded is a 5xx. `jwt.expiresIn` of the session manager is no longer read.
* **core:** `Ident.normalizeEmail()` throws `INVALID_EMAIL` for anything else, and `Webda/Mailer` reads each string as one mailbox: give an array for several.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **auth:** an application sending mails through `EmailPasswordProvider` must set its `baseUrl` parameter. See "Address of the emailed links" in the migration guide.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
* **models:** add getOrNull() to references and links ([#1267](https://github.com/loopingz/webda.io/issues/1267)) ([feeb53d](https://github.com/loopingz/webda.io/commit/feeb53dccc01b4a888aa45c9d59437315e68e1e7)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **auth,core:** an email address belongs to who proved it, and a login flood no longer locks its owner out ([#1353](https://github.com/loopingz/webda.io/issues/1353)) ([62287f0](https://github.com/loopingz/webda.io/commit/62287f0cb5e4a4afc2ca44e297ae1bb23d10b930))
* **auth,fail2ban:** count the failed logins of all the instances together ([#1379](https://github.com/loopingz/webda.io/issues/1379)) ([bb62c0a](https://github.com/loopingz/webda.io/commit/bb62c0ad96e35f78ef5c61daa715a35ddea36e56))
* **auth,hawk,ql:** harden the second factor, the Hawk signatures and the comparisons of absent values ([#1333](https://github.com/loopingz/webda.io/issues/1333)) ([ce1fe48](https://github.com/loopingz/webda.io/commit/ce1fe48d89d3bb8b95b31f09097a1f790b4064dc))
* **auth:** build the emailed links from the configured address only ([#1320](https://github.com/loopingz/webda.io/issues/1320)) ([e002774](https://github.com/loopingz/webda.io/commit/e00277466c775ee339fe72729709465c680f8551))
* **auth:** keep the refresh token family out of the authentication responses ([#1263](https://github.com/loopingz/webda.io/issues/1263)) ([bc08213](https://github.com/loopingz/webda.io/commit/bc082137c5ecfe0f767ad77a07ff4d99b0fba3d6)), refs [#1102](https://github.com/loopingz/webda.io/issues/1102)
* **auth:** link an account only on request and refuse the deleted users ([#1373](https://github.com/loopingz/webda.io/issues/1373)) ([521d15f](https://github.com/loopingz/webda.io/commit/521d15f4e1210e76998b6c7de46d4cb07038fe20))
* **compiler:** export the access rules of the operations ([b5ce394](https://github.com/loopingz/webda.io/commit/b5ce394446f4a0cced1c62ebb2980aeb4e6f03ca))
* **core,auth:** tie a client certificate to its authority and refuse the revoked ones ([#1375](https://github.com/loopingz/webda.io/issues/1375)) ([dcdc77a](https://github.com/loopingz/webda.io/commit/dcdc77ac73fdb8c33be6e95ed2859f721ad78a6e))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,graphql,grpc,mcp:** end the open connections with their session ([#1366](https://github.com/loopingz/webda.io/issues/1366)) ([c7aeff0](https://github.com/loopingz/webda.io/commit/c7aeff04572564e8375631aafa4a3e5e68a55ef9))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core:** accept an email only when it is exactly one address ([#1324](https://github.com/loopingz/webda.io/issues/1324)) ([30bdcec](https://github.com/loopingz/webda.io/commit/30bdcecbb5441f4050fb682c99256133f60c35e5))
* **core:** check links, unknown properties and dry runs like the real call ([#1344](https://github.com/loopingz/webda.io/issues/1344)) ([f93b003](https://github.com/loopingz/webda.io/commit/f93b0039925e39b8df7a8774febdbe74b5be0703))
* **core:** expire the cookie sessions on the server and end them at logout ([#1328](https://github.com/loopingz/webda.io/issues/1328)) ([a55b995](https://github.com/loopingz/webda.io/commit/a55b9952bedb3534894536750c426ba35c15d11e))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** separate the uses of the CryptoService keys and protect the stored ones ([#1345](https://github.com/loopingz/webda.io/issues/1345)) ([df8a2c1](https://github.com/loopingz/webda.io/commit/df8a2c1cfecf369ff3179fceda9ab01c0196d61f))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **fs,fail2ban,auth,core:** binary folders, CAPTCHA scores and one SMS per challenge ([#1431](https://github.com/loopingz/webda.io/issues/1431)) ([57aba55](https://github.com/loopingz/webda.io/commit/57aba553dd6801194b9974defc733cd70300b0ee))
* **iam:** apply a policy change on every instance within seconds ([#1371](https://github.com/loopingz/webda.io/issues/1371)) ([a6a6543](https://github.com/loopingz/webda.io/commit/a6a654347fe23ee698aefb622e0d2d2fbe17b79a))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **oauth,auth:** take the public urls from the configuration and narrow the device flow ([#1337](https://github.com/loopingz/webda.io/issues/1337)) ([8033922](https://github.com/loopingz/webda.io/commit/80339220e53b78a275d010e48f5381fa3f834d12))
* **oauth:** honour the requests for a new login and check the unknown clients ([#1376](https://github.com/loopingz/webda.io/issues/1376)) ([45e9d36](https://github.com/loopingz/webda.io/commit/45e9d36f4be90221fd737bcd69a7dc976863f49d))
* **oidc,iam,auth:** bind an application principal to the issuer of its token ([#1342](https://github.com/loopingz/webda.io/issues/1342)) ([1419c1f](https://github.com/loopingz/webda.io/commit/1419c1f4005150792b293158595754415f130e1b))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))
* **stores:** bound the work of a client query, and never skip an object between pages ([#1354](https://github.com/loopingz/webda.io/issues/1354)) ([968cc39](https://github.com/loopingz/webda.io/commit/968cc39731fa4130bba02d4125b28fbf5ba66944))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/content-mapper bumped to 4.0.0-rc.3
    * @webda/fs bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
</details>

<details><summary>aws: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/aws-v4.0.0-rc.2...aws-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **security:** website '*' no longer allows credentials; a regex: origin cannot use backreferences, lookaround nor word boundaries; OriginFilter and WebsiteOriginFilter are removed.
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **core,utils:** list the key files that the application needs in `keyFiles`. A YAML deployment is merged with the configuration, as in JSON: compare the result with `webda package --config-only -o <file>`.
* **oauth:** a custom login page must honour `prompt=login`, and the other redirect schemes go in `registrationRedirectPatterns`.
* **async:** a custom runner that executes the jobs inside the worker returns `true` from `runsInWorker()`. Stop the workers of the previous version before the update.
* **aws,async:** a function deployed without `webda aws package` must set `allowedLaunchServices`.
* **workout,core:** a value of the logs may be a marker, the next lines of a message start with ` |`, and the log files have the mode `0600`: set `mode` when another account reads them.
* **core:** declare the package of each service in `dependencies`, and package the applications again. Two packages with the same type stop the start and the build.
* **auth,hawk,ql:** `field != value` no longer returns the objects without the field: add `OR field IS NULL`. `User` has two more attributes, `getApiKey()` loses its cache parameter and `checkNonce()` returns a promise.
* **core:** a page that opened such a URL in a tab or a frame gets a download, and an upload without a valid content type is a 400.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **auth,core:** the earlier versions cannot check a scrypt hash: start with `hashing: { "algorithm": "bcrypt" }` to be able to go back. A login older than `reauthMaxAge` gets `REAUTHENTICATION_REQUIRED`, and `User.email` is read-only for the clients.
* **grpc,aws,core:** an HTTP API or a function URL needs the payload format 1.0, an unknown Lambda event fails the invocation, and a unary gRPC call without a message is `UNIMPLEMENTED`.
* **stores:** a query without `LIMIT` returns 1,000 objects at most, an empty page is not always the last one, and a client query beyond the limits is a 400. The subclasses of `SQLRepository` and the SQL dialects have new signatures.
* **oci,oauth,gcp:** a registry with a private address needs `allowedRegistryNetworks`, an attribute holds 100 binaries unless `maxBinaries` is raised, and a client that uploads directly to Google Cloud Storage calls `complete`.
* **core:** `RevokedAccess` needs a store that every instance shares, and a logout that cannot be recorded is a 5xx. `jwt.expiresIn` of the session manager is no longer read.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **ql:** `LIKE` matches the whole value everywhere: write `'%adm%'` for a part of it, in the permission queries too. `ComparisonExpression.likeToRegex()` is replaced by `WebdaQL.likeMatch()`.
* **core,aws,azure:** declare the proxies in `trustedProxies`, also in front of an `h2c` port and of the Lambda and Azure servers. These two answer 413 above `requestLimit`, 10 MB by default.
* **core:** schedule `webda crypto reencrypt` once per rotation period, or set `retireWithoutReencryption`. A token or a session that lives longer than `keyLifespan` needs a higher value.
* **core:** a state-changing request whose `Origin` is not the API's own nor an allowed one is refused with 403 whatever the session, unless it only carries a Bearer token or a Hawk signature. `csrfOrigins` takes exact origins, not regular expressions.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
* **models:** [@created](https://github.com/created)At and [@updated](https://github.com/updated)At attributes set by the repository ([#1272](https://github.com/loopingz/webda.io/issues/1272)) ([ac10830](https://github.com/loopingz/webda.io/commit/ac108309cb50f6c65cd391101dc04668b02f2874)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* **workout,core:** remove credentials and personal data from the logs ([#1338](https://github.com/loopingz/webda.io/issues/1338)) ([6c7f53b](https://github.com/loopingz/webda.io/commit/6c7f53b0030dd73aaa493db8562fbcf1067c6ad4))


### Bug Fixes

* **amqp,async:** safe reconnection, dead-letter queues and schedulers that launch once ([#1414](https://github.com/loopingz/webda.io/issues/1414)) ([01d5b5c](https://github.com/loopingz/webda.io/commit/01d5b5ca63261ec82f7703dc3c355aecc44940fb))
* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **async:** run a queued job once and end the ones whose worker is lost ([#1374](https://github.com/loopingz/webda.io/issues/1374)) ([5fa1dd6](https://github.com/loopingz/webda.io/commit/5fa1dd649c0df7914a78e6b9f2a58961e3c9c95b))
* **auth,core:** an email address belongs to who proved it, and a login flood no longer locks its owner out ([#1353](https://github.com/loopingz/webda.io/issues/1353)) ([62287f0](https://github.com/loopingz/webda.io/commit/62287f0cb5e4a4afc2ca44e297ae1bb23d10b930))
* **auth,hawk,ql:** harden the second factor, the Hawk signatures and the comparisons of absent values ([#1333](https://github.com/loopingz/webda.io/issues/1333)) ([ce1fe48](https://github.com/loopingz/webda.io/commit/ce1fe48d89d3bb8b95b31f09097a1f790b4064dc))
* **aws,async:** run only the services a Lambda function allows ([#1367](https://github.com/loopingz/webda.io/issues/1367)) ([100a32c](https://github.com/loopingz/webda.io/commit/100a32c0bfa8cfa728fdf59e34d45b472a063f77))
* **aws,offline,models,kubernetes,valkey:** DynamoDB indexes that lose no item, a bounded change log, key page tokens ([#1439](https://github.com/loopingz/webda.io/issues/1439)) ([f60cf7a](https://github.com/loopingz/webda.io/commit/f60cf7a39dba421fa15b098780feebd2399b6716))
* **core,aws,azure:** take the origin of a request from its connection or its platform ([#1341](https://github.com/loopingz/webda.io/issues/1341)) ([cc129f4](https://github.com/loopingz/webda.io/commit/cc129f41448b983b425f116e672313dcf93821b8))
* **core,graphql,mcp:** one pipeline for queries, subscriptions and nested calls, with output validation in the tests ([#1425](https://github.com/loopingz/webda.io/issues/1425)) ([7f448a3](https://github.com/loopingz/webda.io/commit/7f448a3d6817aef2a1c017141d06135217abe6fa))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,utils:** keep the key files out of a package and read YAML like JSON ([#1380](https://github.com/loopingz/webda.io/issues/1380)) ([66f46fb](https://github.com/loopingz/webda.io/commit/66f46fb5442f73727fa644104c7a82b6d9b7a906))
* **core:** check the origin of every request that can use ambient credentials ([#1329](https://github.com/loopingz/webda.io/issues/1329)) ([a6b5ec2](https://github.com/loopingz/webda.io/commit/a6b5ec21b5ff1f36436ac00c736675813670431a))
* **core:** do not report a parameter with a default as missing ([#1404](https://github.com/loopingz/webda.io/issues/1404)) ([23860b1](https://github.com/loopingz/webda.io/commit/23860b19c430f173f12114c63f80640c1efc720f)), refs [#1165](https://github.com/loopingz/webda.io/issues/1165)
* **core:** expire the cookie sessions on the server and end them at logout ([#1328](https://github.com/loopingz/webda.io/issues/1328)) ([a55b995](https://github.com/loopingz/webda.io/commit/a55b9952bedb3534894536750c426ba35c15d11e))
* **core:** load only the modules of the declared dependencies ([#1336](https://github.com/loopingz/webda.io/issues/1336)) ([2b04bec](https://github.com/loopingz/webda.io/commit/2b04bec7ca38be02b3a2bf16c107b0ef3fc45797))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** rotate the CryptoService keys and end their lifespan ([#1325](https://github.com/loopingz/webda.io/issues/1325)) ([cfaba54](https://github.com/loopingz/webda.io/commit/cfaba5490ef3056866acf3be729a311ca528d2f5))
* **core:** serve the binaries streamed by the framework as downloads ([#1323](https://github.com/loopingz/webda.io/issues/1323)) ([510555a](https://github.com/loopingz/webda.io/commit/510555a9b8055cce1075bbf1d56e5f1b31225514))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **fs:** validate the binary hash before building a storage path ([#1318](https://github.com/loopingz/webda.io/issues/1318)) ([816b2dc](https://github.com/loopingz/webda.io/commit/816b2dc3975fb3aece9e125a5c58b6a45b57bbc3))
* **gcp,async,amqp,fs,core:** give failed messages back, relaunch stuck actions, check dead-letter queues ([#1434](https://github.com/loopingz/webda.io/issues/1434)) ([635bc66](https://github.com/loopingz/webda.io/commit/635bc661c2f28376e97bce0508e50cc4d6fc2e07))
* **gcp,azure,fs:** never remove a content another object is attaching ([#1339](https://github.com/loopingz/webda.io/issues/1339)) ([1380201](https://github.com/loopingz/webda.io/commit/1380201503e3f6602184489d70f0871157f6f640))
* **grpc,aws,core:** never take an interrupted input or an unknown event for a normal request ([#1357](https://github.com/loopingz/webda.io/issues/1357)) ([9c79cc0](https://github.com/loopingz/webda.io/commit/9c79cc0a045fff4f1b2617eedd9503de537805c6))
* **models,azure,kubernetes,aws,offline:** writes without condition retry until stored, Cosmos ties by key, a budget for the replay lookup ([#1444](https://github.com/loopingz/webda.io/issues/1444)) ([abe5a67](https://github.com/loopingz/webda.io/commit/abe5a67d68abc41406e7a659897d05b07e461e8c))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **oauth:** honour the requests for a new login and check the unknown clients ([#1376](https://github.com/loopingz/webda.io/issues/1376)) ([45e9d36](https://github.com/loopingz/webda.io/commit/45e9d36f4be90221fd737bcd69a7dc976863f49d))
* **oci,oauth,gcp:** guard the requests to addresses the application did not choose ([#1332](https://github.com/loopingz/webda.io/issues/1332)) ([bc50d1f](https://github.com/loopingz/webda.io/commit/bc50d1fad0b63508e8fa6064818dace06d5d29f4))
* **ql:** match LIKE in linear time and bound the work of a query ([#1346](https://github.com/loopingz/webda.io/issues/1346)) ([d0ce7d7](https://github.com/loopingz/webda.io/commit/d0ce7d7d7ead707d82f916d4f288c41bd91c2a95))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))
* **security:** safe patterns, credentialed CORS, upload limits and the other review findings ([#1418](https://github.com/loopingz/webda.io/issues/1418)) ([787c604](https://github.com/loopingz/webda.io/commit/787c604c27041dcd0cb8441341810360c0b692a7))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** bound the work of a client query, and never skip an object between pages ([#1354](https://github.com/loopingz/webda.io/issues/1354)) ([968cc39](https://github.com/loopingz/webda.io/commit/968cc39731fa4130bba02d4125b28fbf5ba66944))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-rc.3
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/bench bumped to 4.0.0-rc.3
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>azure: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/azure-v4.0.0-rc.2...azure-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **security:** website '*' no longer allows credentials; a regex: origin cannot use backreferences, lookaround nor word boundaries; OriginFilter and WebsiteOriginFilter are removed.
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **core,postgres,runtime:** `/ready` stays at 200 with `degraded: true` while the connection is lost, a NUL character is a 400, and each process has its own identifier in the cluster.
* **core,utils:** list the key files that the application needs in `keyFiles`. A YAML deployment is merged with the configuration, as in JSON: compare the result with `webda package --config-only -o <file>`.
* **oauth:** a custom login page must honour `prompt=login`, and the other redirect schemes go in `registrationRedirectPatterns`.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **auth,hawk,ql:** `field != value` no longer returns the objects without the field: add `OR field IS NULL`. `User` has two more attributes, `getApiKey()` loses its cache parameter and `checkNonce()` returns a promise.
* **core:** a page that opened such a URL in a tab or a frame gets a download, and an upload without a valid content type is a 400.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **auth,core:** the earlier versions cannot check a scrypt hash: start with `hashing: { "algorithm": "bcrypt" }` to be able to go back. A login older than `reauthMaxAge` gets `REAUTHENTICATION_REQUIRED`, and `User.email` is read-only for the clients.
* **stores:** a query without `LIMIT` returns 1,000 objects at most, an empty page is not always the last one, and a client query beyond the limits is a 400. The subclasses of `SQLRepository` and the SQL dialects have new signatures.
* **oci,oauth,gcp:** a registry with a private address needs `allowedRegistryNetworks`, an attribute holds 100 binaries unless `maxBinaries` is raised, and a client that uploads directly to Google Cloud Storage calls `complete`.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **ql:** `LIKE` matches the whole value everywhere: write `'%adm%'` for a part of it, in the permission queries too. `ComparisonExpression.likeToRegex()` is replaced by `WebdaQL.likeMatch()`.
* **core,aws,azure:** declare the proxies in `trustedProxies`, also in front of an `h2c` port and of the Lambda and Azure servers. These two answer 413 above `requestLimit`, 10 MB by default.
* **core:** schedule `webda crypto reencrypt` once per rotation period, or set `retireWithoutReencryption`. A token or a session that lives longer than `keyLifespan` needs a higher value.
* **core:** a state-changing request whose `Origin` is not the API's own nor an allowed one is refused with 403 whatever the session, unless it only carries a Bearer token or a Hawk signature. `csrfOrigins` takes exact origins, not regular expressions.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **models:** [@created](https://github.com/created)At and [@updated](https://github.com/updated)At attributes set by the repository ([#1272](https://github.com/loopingz/webda.io/issues/1272)) ([ac10830](https://github.com/loopingz/webda.io/commit/ac108309cb50f6c65cd391101dc04668b02f2874)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **auth,core:** an email address belongs to who proved it, and a login flood no longer locks its owner out ([#1353](https://github.com/loopingz/webda.io/issues/1353)) ([62287f0](https://github.com/loopingz/webda.io/commit/62287f0cb5e4a4afc2ca44e297ae1bb23d10b930))
* **auth,hawk,ql:** harden the second factor, the Hawk signatures and the comparisons of absent values ([#1333](https://github.com/loopingz/webda.io/issues/1333)) ([ce1fe48](https://github.com/loopingz/webda.io/commit/ce1fe48d89d3bb8b95b31f09097a1f790b4064dc))
* **core,aws,azure:** take the origin of a request from its connection or its platform ([#1341](https://github.com/loopingz/webda.io/issues/1341)) ([cc129f4](https://github.com/loopingz/webda.io/commit/cc129f41448b983b425f116e672313dcf93821b8))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,graphql,mcp:** one pipeline for queries, subscriptions and nested calls, with output validation in the tests ([#1425](https://github.com/loopingz/webda.io/issues/1425)) ([7f448a3](https://github.com/loopingz/webda.io/commit/7f448a3d6817aef2a1c017141d06135217abe6fa))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,postgres,runtime:** recover each instance after a lost connection ([#1382](https://github.com/loopingz/webda.io/issues/1382)) ([dd0338d](https://github.com/loopingz/webda.io/commit/dd0338d6b3a513aa89a3214434f392f1e83a568b))
* **core,utils:** keep the key files out of a package and read YAML like JSON ([#1380](https://github.com/loopingz/webda.io/issues/1380)) ([66f46fb](https://github.com/loopingz/webda.io/commit/66f46fb5442f73727fa644104c7a82b6d9b7a906))
* **core:** check the origin of every request that can use ambient credentials ([#1329](https://github.com/loopingz/webda.io/issues/1329)) ([a6b5ec2](https://github.com/loopingz/webda.io/commit/a6b5ec21b5ff1f36436ac00c736675813670431a))
* **core:** do not report a parameter with a default as missing ([#1404](https://github.com/loopingz/webda.io/issues/1404)) ([23860b1](https://github.com/loopingz/webda.io/commit/23860b19c430f173f12114c63f80640c1efc720f)), refs [#1165](https://github.com/loopingz/webda.io/issues/1165)
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** rotate the CryptoService keys and end their lifespan ([#1325](https://github.com/loopingz/webda.io/issues/1325)) ([cfaba54](https://github.com/loopingz/webda.io/commit/cfaba5490ef3056866acf3be729a311ca528d2f5))
* **core:** serve the binaries streamed by the framework as downloads ([#1323](https://github.com/loopingz/webda.io/issues/1323)) ([510555a](https://github.com/loopingz/webda.io/commit/510555a9b8055cce1075bbf1d56e5f1b31225514))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **gcp,azure,fs:** never remove a content another object is attaching ([#1339](https://github.com/loopingz/webda.io/issues/1339)) ([1380201](https://github.com/loopingz/webda.io/commit/1380201503e3f6602184489d70f0871157f6f640))
* **models,azure,kubernetes,aws,offline:** writes without condition retry until stored, Cosmos ties by key, a budget for the replay lookup ([#1444](https://github.com/loopingz/webda.io/issues/1444)) ([abe5a67](https://github.com/loopingz/webda.io/commit/abe5a67d68abc41406e7a659897d05b07e461e8c))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **oauth:** honour the requests for a new login and check the unknown clients ([#1376](https://github.com/loopingz/webda.io/issues/1376)) ([45e9d36](https://github.com/loopingz/webda.io/commit/45e9d36f4be90221fd737bcd69a7dc976863f49d))
* **oci,oauth,gcp:** guard the requests to addresses the application did not choose ([#1332](https://github.com/loopingz/webda.io/issues/1332)) ([bc50d1f](https://github.com/loopingz/webda.io/commit/bc50d1fad0b63508e8fa6064818dace06d5d29f4))
* **ql:** match LIKE in linear time and bound the work of a query ([#1346](https://github.com/loopingz/webda.io/issues/1346)) ([d0ce7d7](https://github.com/loopingz/webda.io/commit/d0ce7d7d7ead707d82f916d4f288c41bd91c2a95))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))
* **security:** safe patterns, credentialed CORS, upload limits and the other review findings ([#1418](https://github.com/loopingz/webda.io/issues/1418)) ([787c604](https://github.com/loopingz/webda.io/commit/787c604c27041dcd0cb8441341810360c0b692a7))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** bound the work of a client query, and never skip an object between pages ([#1354](https://github.com/loopingz/webda.io/issues/1354)) ([968cc39](https://github.com/loopingz/webda.io/commit/968cc39731fa4130bba02d4125b28fbf5ba66944))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/oci bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>bench: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/bench-v4.0.0-rc.2...bench-v4.0.0-rc.3) (2027-01-02)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/test bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
</details>

<details><summary>cache: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/cache-v4.0.0-rc.2...cache-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.

### Bug Fixes

* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/decorators bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>cloudevents: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/cloudevents-v4.0.0-rc.2...cloudevents-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **serialize,core,kubernetes,workflow:** `KubeRunner` needs the right to create the Secrets and to delete the Jobs in their namespace.
* **cloudevents:** set `bearerToken`, `requireAuthentication`, `allowedUsers` or `allowAnonymous: true` on the receiver, and override `getSinkPolicy()` for an `http` or an internal sink.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **cloudevents:** authenticate senders, isolate subscriptions and bound their filters ([#1321](https://github.com/loopingz/webda.io/issues/1321)) ([a6ee1e8](https://github.com/loopingz/webda.io/commit/a6ee1e855d644e8bf8e311564d289d42aff5d4d2))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **models,core:** let correct application code compile without a cast ([#1419](https://github.com/loopingz/webda.io/issues/1419)) ([d51cda5](https://github.com/loopingz/webda.io/commit/d51cda5f21c217bb5afae2ef3e9146e8e8830f99))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))
* **serialize,core,kubernetes,workflow:** read messages and stored objects as data only ([#1356](https://github.com/loopingz/webda.io/issues/1356)) ([9addd13](https://github.com/loopingz/webda.io/commit/9addd138420ecceca207d83d433a95fdae830e21))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/decorators bumped to 4.0.0-rc.2
    * @webda/utils bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>compiler: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/compiler-v4.0.0-rc.2...compiler-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **core,debug:** in YAML, the real secret replaces the encrypted text that the service used: the sessions end, and what was encrypted with the former text needs it. `webda package --config-only` needs `-o <file>` outside a terminal.
* **workflow:** the code that sends a signal by its key alone must name its target: update the senders first. Launching a flow asks for a signed-in user or application, unless the flow is `public`.
* **core:** build the modules again and read the warnings of the start. An application without `webda.namespace` serves its own models, and no longer the ones of the framework.
* **core:** declare the package of each service in `dependencies`, and package the applications again. Two packages with the same type stop the start and the build.
* **core:** a rule that names an operation that is not registered stops the start of the application.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* the `_` attributes of the framework models (`_user`, `_avatar`...) leave their Input schema and the `__` ones (`__profile`, `__data`...) their Input and Output schemas. The generated contracts (OpenAPI, gRPC) change accordingly.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* [@server](https://github.com/server)Only attributes, and annotations for the _ and __ prefixes ([#1261](https://github.com/loopingz/webda.io/issues/1261)) ([2101538](https://github.com/loopingz/webda.io/commit/2101538b1dbd599efea00c9ff49d6f0b1a0aa287))
* **compiler:** add the webda 3 migration modules to webdac code ([#1277](https://github.com/loopingz/webda.io/issues/1277)) ([4b1baea](https://github.com/loopingz/webda.io/commit/4b1baea871ae00f9d561574c1e491ec39f5b6945))
* **compiler:** replace a thrown HTTP status by a WebdaError in webdac code ([#1279](https://github.com/loopingz/webda.io/issues/1279)) ([4625ef8](https://github.com/loopingz/webda.io/commit/4625ef8079f70d228e7e1996da38cd987861b7b6))
* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** keep models and operations out of the domain with @Restrict ([#1276](https://github.com/loopingz/webda.io/issues/1276)) ([c8bbd7b](https://github.com/loopingz/webda.io/commit/c8bbd7b6d0b87225493089925b001d7fe4ecd277))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **models:** [@created](https://github.com/created)At and [@updated](https://github.com/updated)At attributes set by the repository ([#1272](https://github.com/loopingz/webda.io/issues/1272)) ([ac10830](https://github.com/loopingz/webda.io/commit/ac108309cb50f6c65cd391101dc04668b02f2874)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **async:** only take the known keys of an entry of the operations file ([9384046](https://github.com/loopingz/webda.io/commit/9384046eee5efe3de1a092af05f3eacf9db6e415))
* **compiler:** close the gaps of the migration codemods found on a real application ([#1298](https://github.com/loopingz/webda.io/issues/1298)) ([19abffb](https://github.com/loopingz/webda.io/commit/19abffba07d7ea441916aec968ef9a7c75d7e4d9))
* **compiler:** export the access rules of the operations ([b5ce394](https://github.com/loopingz/webda.io/commit/b5ce394446f4a0cced1c62ebb2980aeb4e6f03ca))
* **compiler:** export the actions of an unmarked module for the system only ([34e64a7](https://github.com/loopingz/webda.io/commit/34e64a715ce06a406bb1445df2b69c4c878c04d2))
* **compiler:** fail the build on a syntax error ([#1303](https://github.com/loopingz/webda.io/issues/1303)) ([6f8289d](https://github.com/loopingz/webda.io/commit/6f8289d4ac7355d0ad816f02dc91939139c00865))
* **compiler:** only reference the deployment schema in deployments ([#1269](https://github.com/loopingz/webda.io/issues/1269)) ([68336af](https://github.com/loopingz/webda.io/commit/68336af5952dff6dca6ecfca42984e81e47dbb33)), refs [#1256](https://github.com/loopingz/webda.io/issues/1256)
* **compiler:** print every compile error before the build exits ([#1299](https://github.com/loopingz/webda.io/issues/1299)) ([d848bc6](https://github.com/loopingz/webda.io/commit/d848bc6c016ee733384f0223c105a692045b2494))
* **core,debug:** mask the secrets, decrypt the YAML ones and debug on this machine only ([#1381](https://github.com/loopingz/webda.io/issues/1381)) ([c58ea93](https://github.com/loopingz/webda.io/commit/c58ea936eb4c034d8d883f7144534b5830e0029a))
* **core:** accept behavior attributes whose name does not start with a letter ([#1270](https://github.com/loopingz/webda.io/issues/1270)) ([d4d3cc7](https://github.com/loopingz/webda.io/commit/d4d3cc79dfd3043eb564bc8efab76c6b4d6a8a8a)), refs [#1254](https://github.com/loopingz/webda.io/issues/1254)
* **core:** apply every exclusion and every permission rule of a model ([#1361](https://github.com/loopingz/webda.io/issues/1361)) ([98d4bf9](https://github.com/loopingz/webda.io/commit/98d4bf98a6b551303eed76c2d00f118509053f1f))
* **core:** apply the access options of a model action ([#1295](https://github.com/loopingz/webda.io/issues/1295)) ([f2bfee6](https://github.com/loopingz/webda.io/commit/f2bfee6c7e609e903514f5d950f4803b4698e86d))
* **core:** load only the modules of the declared dependencies ([#1336](https://github.com/loopingz/webda.io/issues/1336)) ([2b04bec](https://github.com/loopingz/webda.io/commit/2b04bec7ca38be02b3a2bf16c107b0ef3fc45797))
* **core:** refuse to start on a rule that names no operation ([#1314](https://github.com/loopingz/webda.io/issues/1314)) ([eb15a47](https://github.com/loopingz/webda.io/commit/eb15a470e064f161a5010a24857629bb7c85c374))
* **workflow:** keep the rights of the launcher and name the target of a signal ([#1372](https://github.com/loopingz/webda.io/issues/1372)) ([64b1dca](https://github.com/loopingz/webda.io/commit/64b1dcad0e7181ad4e5586b1e3668118e2a49927))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/content-mapper bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>content-mapper: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/content-mapper-v4.0.0-rc.2...content-mapper-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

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
</details>

<details><summary>core: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/core-v4.0.0-rc.2...core-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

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
</details>

<details><summary>create: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/create-v4.0.0-rc.2...create-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core,utils:** list the key files that the application needs in `keyFiles`. A YAML deployment is merged with the configuration, as in JSON: compare the result with `webda package --config-only -o <file>`.
* **stores:** a query without `LIMIT` returns 1,000 objects at most, an empty page is not always the last one, and a client query beyond the limits is a 400. The subclasses of `SQLRepository` and the SQL dialects have new signatures.

### Features

* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Bug Fixes

* **core,utils:** keep the key files out of a package and read YAML like JSON ([#1380](https://github.com/loopingz/webda.io/issues/1380)) ([66f46fb](https://github.com/loopingz/webda.io/commit/66f46fb5442f73727fa644104c7a82b6d9b7a906))
* **stores:** bound the work of a client query, and never skip an object between pages ([#1354](https://github.com/loopingz/webda.io/issues/1354)) ([968cc39](https://github.com/loopingz/webda.io/commit/968cc39731fa4130bba02d4125b28fbf5ba66944))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>debug: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/debug-v4.0.0-rc.2...debug-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **core,debug:** in YAML, the real secret replaces the encrypted text that the service used: the sessions end, and what was encrypted with the former text needs it. `webda package --config-only` needs `-o <file>` outside a terminal.
* **core:** build the modules again and read the warnings of the start. An application without `webda.namespace` serves its own models, and no longer the ones of the framework.
* **workout,core:** a value of the logs may be a marker, the next lines of a message start with ` |`, and the log files have the mode `0600`: set `mode` when another account reads them.
* **core:** declare the package of each service in `dependencies`, and package the applications again. Two packages with the same type stop the start and the build.

### Features

* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* **workout,core:** remove credentials and personal data from the logs ([#1338](https://github.com/loopingz/webda.io/issues/1338)) ([6c7f53b](https://github.com/loopingz/webda.io/commit/6c7f53b0030dd73aaa493db8562fbcf1067c6ad4))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **core,debug:** mask the secrets, decrypt the YAML ones and debug on this machine only ([#1381](https://github.com/loopingz/webda.io/issues/1381)) ([c58ea93](https://github.com/loopingz/webda.io/commit/c58ea936eb4c034d8d883f7144534b5830e0029a))
* **core:** apply every exclusion and every permission rule of a model ([#1361](https://github.com/loopingz/webda.io/issues/1361)) ([98d4bf9](https://github.com/loopingz/webda.io/commit/98d4bf98a6b551303eed76c2d00f118509053f1f))
* **core:** load only the modules of the declared dependencies ([#1336](https://github.com/loopingz/webda.io/issues/1336)) ([2b04bec](https://github.com/loopingz/webda.io/commit/2b04bec7ca38be02b3a2bf16c107b0ef3fc45797))
* **core:** refuse to register an operation with a permissionQuery ([0654b0c](https://github.com/loopingz/webda.io/commit/0654b0c26dd7be1b6be4c88723a3138f1b1b53fb))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **debug:** do not start the terminal UI without a terminal ([#1268](https://github.com/loopingz/webda.io/issues/1268)) ([07300c7](https://github.com/loopingz/webda.io/commit/07300c737aa01f49abe31c38d5964478bdbc90db)), refs [#1255](https://github.com/loopingz/webda.io/issues/1255)


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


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
</details>

<details><summary>decorators: 4.0.0-rc.2</summary>

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/decorators-v4.0.0-rc.1...decorators-v4.0.0-rc.2) (2027-01-02)


### Features

* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
</details>

<details><summary>elasticsearch: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/elasticsearch-v4.0.0-rc.2...elasticsearch-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **core:** build the modules again and read the warnings of the start. An application without `webda.namespace` serves its own models, and no longer the ones of the framework.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.

### Features

* **core:** keep models and operations out of the domain with @Restrict ([#1276](https://github.com/loopingz/webda.io/issues/1276)) ([c8bbd7b](https://github.com/loopingz/webda.io/commit/c8bbd7b6d0b87225493089925b001d7fe4ecd277))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **content-mapper:** escape the query templates written inside of an expression ([e237f92](https://github.com/loopingz/webda.io/commit/e237f92fc637c5758d212e32b3800fd169dac52b))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core:** apply every exclusion and every permission rule of a model ([#1361](https://github.com/loopingz/webda.io/issues/1361)) ([98d4bf9](https://github.com/loopingz/webda.io/commit/98d4bf98a6b551303eed76c2d00f118509053f1f))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>eslint-plugin: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/eslint-plugin-v4.0.0-rc.2...eslint-plugin-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* the `_` attributes of the framework models (`_user`, `_avatar`...) leave their Input schema and the `__` ones (`__profile`, `__data`...) their Input and Output schemas. The generated contracts (OpenAPI, gRPC) change accordingly.
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* [@server](https://github.com/server)Only attributes, and annotations for the _ and __ prefixes ([#1261](https://github.com/loopingz/webda.io/issues/1261)) ([2101538](https://github.com/loopingz/webda.io/commit/2101538b1dbd599efea00c9ff49d6f0b1a0aa287))
* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **models:** [@created](https://github.com/created)At and [@updated](https://github.com/updated)At attributes set by the repository ([#1272](https://github.com/loopingz/webda.io/issues/1272)) ([ac10830](https://github.com/loopingz/webda.io/commit/ac108309cb50f6c65cd391101dc04668b02f2874)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))
</details>

<details><summary>fail2ban: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/fail2ban-v4.0.0-rc.2...fail2ban-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **fs,fail2ban,auth,core:** CaptchaService.minScore has no default and requires a score when set.
* **security:** website '*' no longer allows credentials; a regex: origin cannot use backreferences, lookaround nor word boundaries; OriginFilter and WebsiteOriginFilter are removed.
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **auth,fail2ban:** with several instances, map both models to a store that they share. The failures counted before the upgrade are dropped.
* **oauth:** a custom login page must honour `prompt=login`, and the other redirect schemes go in `registrationRedirectPatterns`.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **serialize,core,kubernetes,workflow:** `KubeRunner` needs the right to create the Secrets and to delete the Jobs in their namespace.
* **fail2ban:** `404-scan` is no longer a default rule: add `NOT_FOUND_SCAN_RULE` to `rules`. A custom storage sees networks as keys, and its `increment` must be atomic.
* **core:** a rule that names an operation that is not registered stops the start of the application.
* **graphql:** authorize a subscription and a list query like their operation ([#1313](https://github.com/loopingz/webda.io/issues/1313))
* **core:** authorize an operation before reading its input ([#1311](https://github.com/loopingz/webda.io/issues/1311))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **auth,fail2ban:** count the failed logins of all the instances together ([#1379](https://github.com/loopingz/webda.io/issues/1379)) ([bb62c0a](https://github.com/loopingz/webda.io/commit/bb62c0ad96e35f78ef5c61daa715a35ddea36e56))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core:** authorize an operation before reading its input ([#1311](https://github.com/loopingz/webda.io/issues/1311)) ([4ef99e9](https://github.com/loopingz/webda.io/commit/4ef99e966d70f42f0c176978cc243f68fc261257))
* **core:** refuse to start on a rule that names no operation ([#1314](https://github.com/loopingz/webda.io/issues/1314)) ([eb15a47](https://github.com/loopingz/webda.io/commit/eb15a470e064f161a5010a24857629bb7c85c374))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **fail2ban:** count reported authentication failures, bound the CAPTCHA attempts, let operators act on bans ([#1334](https://github.com/loopingz/webda.io/issues/1334)) ([fdcacf7](https://github.com/loopingz/webda.io/commit/fdcacf771ed765a776ccb07f5c48f5bec38e75ab))
* **fs,fail2ban,auth,core:** binary folders, CAPTCHA scores and one SMS per challenge ([#1431](https://github.com/loopingz/webda.io/issues/1431)) ([57aba55](https://github.com/loopingz/webda.io/commit/57aba553dd6801194b9974defc733cd70300b0ee))
* **graphql:** authorize a subscription and a list query like their operation ([#1313](https://github.com/loopingz/webda.io/issues/1313)) ([6e2861c](https://github.com/loopingz/webda.io/commit/6e2861c6f6d6d8da0f5465589a30de11fd8ab43c))
* **oauth:** honour the requests for a new login and check the unknown clients ([#1376](https://github.com/loopingz/webda.io/issues/1376)) ([45e9d36](https://github.com/loopingz/webda.io/commit/45e9d36f4be90221fd737bcd69a7dc976863f49d))
* **security:** safe patterns, credentialed CORS, upload limits and the other review findings ([#1418](https://github.com/loopingz/webda.io/issues/1418)) ([787c604](https://github.com/loopingz/webda.io/commit/787c604c27041dcd0cb8441341810360c0b692a7))
* **serialize,core,kubernetes,workflow:** read messages and stored objects as data only ([#1356](https://github.com/loopingz/webda.io/issues/1356)) ([9addd13](https://github.com/loopingz/webda.io/commit/9addd138420ecceca207d83d433a95fdae830e21))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-rc.3
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>fs: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/fs-v4.0.0-rc.2...fs-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **fs,fail2ban,auth,core:** CaptchaService.minScore has no default and requires a score when set.
* **security:** website '*' no longer allows credentials; a regex: origin cannot use backreferences, lookaround nor word boundaries; OriginFilter and WebsiteOriginFilter are removed.
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **core,postgres,runtime:** `/ready` stays at 200 with `degraded: true` while the connection is lost, a NUL character is a 400, and each process has its own identifier in the cluster.
* **serialize,core,kubernetes,workflow:** `KubeRunner` needs the right to create the Secrets and to delete the Jobs in their namespace.
* **core:** a page that opened such a URL in a tab or a frame gets a download, and an upload without a valid content type is a 400.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **core:** stop every instance of the previous version before starting this one: it cannot read what this one writes. The `local` and `password` encrypters refuse their former format until `webda config encrypt --upgrade`.
* **oci,oauth,gcp:** a registry with a private address needs `allowedRegistryNetworks`, an attribute holds 100 binaries unless `maxBinaries` is raised, and a client that uploads directly to Google Cloud Storage calls `complete`.
* **core:** an application framed by another site must change `X-Frame-Options`, and a stream silent for 5 minutes needs a heartbeat or a higher `connectionTimeout`.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **amqp,async:** safe reconnection, dead-letter queues and schedulers that launch once ([#1414](https://github.com/loopingz/webda.io/issues/1414)) ([01d5b5c](https://github.com/loopingz/webda.io/commit/01d5b5ca63261ec82f7703dc3c355aecc44940fb))
* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **aws,offline,models,kubernetes,valkey:** DynamoDB indexes that lose no item, a bounded change log, key page tokens ([#1439](https://github.com/loopingz/webda.io/issues/1439)) ([f60cf7a](https://github.com/loopingz/webda.io/commit/f60cf7a39dba421fa15b098780feebd2399b6716))
* **core,gcp,fs,async,amqp:** consumers and crons finish their work on stop, atomic FileQueue locks, Pub/Sub errors ([#1443](https://github.com/loopingz/webda.io/issues/1443)) ([34fc763](https://github.com/loopingz/webda.io/commit/34fc7639b4db2d688a9a44750b5282d6d2ea4c2c))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,postgres,runtime:** recover each instance after a lost connection ([#1382](https://github.com/loopingz/webda.io/issues/1382)) ([dd0338d](https://github.com/loopingz/webda.io/commit/dd0338d6b3a513aa89a3214434f392f1e83a568b))
* **core,tests:** two races behind flaky tests, and tests that depended on the speed of the machine ([#1450](https://github.com/loopingz/webda.io/issues/1450)) ([259a86c](https://github.com/loopingz/webda.io/commit/259a86cd0f055419ef9951079617ef9b283fffa2))
* **core,workflow,gcp,amqp,async:** default services with a boot cache, one stop contract for consumers ([#1446](https://github.com/loopingz/webda.io/issues/1446)) ([5856b75](https://github.com/loopingz/webda.io/commit/5856b75cae68692b8a5fc591531a4a60b1d50866))
* **core:** answer malformed requests with 400, send security headers and bound the connections ([#1319](https://github.com/loopingz/webda.io/issues/1319)) ([1ebb077](https://github.com/loopingz/webda.io/commit/1ebb07743b1c5721e1db9bf4aca4c83cda4c41cc))
* **core:** do not report a parameter with a default as missing ([#1404](https://github.com/loopingz/webda.io/issues/1404)) ([23860b1](https://github.com/loopingz/webda.io/commit/23860b19c430f173f12114c63f80640c1efc720f)), refs [#1165](https://github.com/loopingz/webda.io/issues/1165)
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** separate the uses of the CryptoService keys and protect the stored ones ([#1345](https://github.com/loopingz/webda.io/issues/1345)) ([df8a2c1](https://github.com/loopingz/webda.io/commit/df8a2c1cfecf369ff3179fceda9ab01c0196d61f))
* **core:** serve the binaries streamed by the framework as downloads ([#1323](https://github.com/loopingz/webda.io/issues/1323)) ([510555a](https://github.com/loopingz/webda.io/commit/510555a9b8055cce1075bbf1d56e5f1b31225514))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **fs,fail2ban,auth,core:** binary folders, CAPTCHA scores and one SMS per challenge ([#1431](https://github.com/loopingz/webda.io/issues/1431)) ([57aba55](https://github.com/loopingz/webda.io/commit/57aba553dd6801194b9974defc733cd70300b0ee))
* **fs:** validate the binary hash before building a storage path ([#1318](https://github.com/loopingz/webda.io/issues/1318)) ([816b2dc](https://github.com/loopingz/webda.io/commit/816b2dc3975fb3aece9e125a5c58b6a45b57bbc3))
* **gcp,async,amqp,fs,core:** give failed messages back, relaunch stuck actions, check dead-letter queues ([#1434](https://github.com/loopingz/webda.io/issues/1434)) ([635bc66](https://github.com/loopingz/webda.io/commit/635bc661c2f28376e97bce0508e50cc4d6fc2e07))
* **gcp,azure,fs:** never remove a content another object is attaching ([#1339](https://github.com/loopingz/webda.io/issues/1339)) ([1380201](https://github.com/loopingz/webda.io/commit/1380201503e3f6602184489d70f0871157f6f640))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **oci,oauth,gcp:** guard the requests to addresses the application did not choose ([#1332](https://github.com/loopingz/webda.io/issues/1332)) ([bc50d1f](https://github.com/loopingz/webda.io/commit/bc50d1fad0b63508e8fa6064818dace06d5d29f4))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))
* **security:** safe patterns, credentialed CORS, upload limits and the other review findings ([#1418](https://github.com/loopingz/webda.io/issues/1418)) ([787c604](https://github.com/loopingz/webda.io/commit/787c604c27041dcd0cb8441341810360c0b692a7))
* **serialize,core,kubernetes,workflow:** read messages and stored objects as data only ([#1356](https://github.com/loopingz/webda.io/issues/1356)) ([9addd13](https://github.com/loopingz/webda.io/commit/9addd138420ecceca207d83d433a95fdae830e21))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/bench bumped to 4.0.0-rc.3
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>gcp: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/gcp-v4.0.0-rc.2...gcp-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **security:** website '*' no longer allows credentials; a regex: origin cannot use backreferences, lookaround nor word boundaries; OriginFilter and WebsiteOriginFilter are removed.
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **core:** build the modules again and read the warnings of the start. An application without `webda.namespace` serves its own models, and no longer the ones of the framework.
* **workout,core:** a value of the logs may be a marker, the next lines of a message start with ` |`, and the log files have the mode `0600`: set `mode` when another account reads them.
* **core:** a page that opened such a URL in a tab or a frame gets a download, and an upload without a valid content type is a 400.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **auth,core:** the earlier versions cannot check a scrypt hash: start with `hashing: { "algorithm": "bcrypt" }` to be able to go back. A login older than `reauthMaxAge` gets `REAUTHENTICATION_REQUIRED`, and `User.email` is read-only for the clients.
* **stores:** a query without `LIMIT` returns 1,000 objects at most, an empty page is not always the last one, and a client query beyond the limits is a 400. The subclasses of `SQLRepository` and the SQL dialects have new signatures.
* **oci,oauth,gcp:** a registry with a private address needs `allowedRegistryNetworks`, an attribute holds 100 binaries unless `maxBinaries` is raised, and a client that uploads directly to Google Cloud Storage calls `complete`.
* **core,models:** an application whose persistence file cannot be read no longer starts, and the file is left as it is.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **ql:** `LIKE` matches the whole value everywhere: write `'%adm%'` for a part of it, in the permission queries too. `ComparisonExpression.likeToRegex()` is replaced by `WebdaQL.likeMatch()`.
* **core:** schedule `webda crypto reencrypt` once per rotation period, or set `retireWithoutReencryption`. A token or a session that lives longer than `keyLifespan` needs a higher value.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **models:** [@created](https://github.com/created)At and [@updated](https://github.com/updated)At attributes set by the repository ([#1272](https://github.com/loopingz/webda.io/issues/1272)) ([ac10830](https://github.com/loopingz/webda.io/commit/ac108309cb50f6c65cd391101dc04668b02f2874)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* **workout,core:** remove credentials and personal data from the logs ([#1338](https://github.com/loopingz/webda.io/issues/1338)) ([6c7f53b](https://github.com/loopingz/webda.io/commit/6c7f53b0030dd73aaa493db8562fbcf1067c6ad4))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **auth,core:** an email address belongs to who proved it, and a login flood no longer locks its owner out ([#1353](https://github.com/loopingz/webda.io/issues/1353)) ([62287f0](https://github.com/loopingz/webda.io/commit/62287f0cb5e4a4afc2ca44e297ae1bb23d10b930))
* **content-mapper:** read nullable relations, stored initialisers and same-name types, or fail the build ([#1415](https://github.com/loopingz/webda.io/issues/1415)) ([a3a7c78](https://github.com/loopingz/webda.io/commit/a3a7c78f7476393c47a3ff1cb44dec32cb6e6cfa))
* **core,gcp,fs,async,amqp:** consumers and crons finish their work on stop, atomic FileQueue locks, Pub/Sub errors ([#1443](https://github.com/loopingz/webda.io/issues/1443)) ([34fc763](https://github.com/loopingz/webda.io/commit/34fc7639b4db2d688a9a44750b5282d6d2ea4c2c))
* **core,graphql,mcp:** one pipeline for queries, subscriptions and nested calls, with output validation in the tests ([#1425](https://github.com/loopingz/webda.io/issues/1425)) ([7f448a3](https://github.com/loopingz/webda.io/commit/7f448a3d6817aef2a1c017141d06135217abe6fa))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,models:** refuse ambiguous primary keys and unreadable persistence files ([#1359](https://github.com/loopingz/webda.io/issues/1359)) ([c93c737](https://github.com/loopingz/webda.io/commit/c93c737a4089b8d1bd6e7ec1c83e2139d17b1f2b))
* **core,workflow,gcp,amqp,async:** default services with a boot cache, one stop contract for consumers ([#1446](https://github.com/loopingz/webda.io/issues/1446)) ([5856b75](https://github.com/loopingz/webda.io/commit/5856b75cae68692b8a5fc591531a4a60b1d50866))
* **core:** apply every exclusion and every permission rule of a model ([#1361](https://github.com/loopingz/webda.io/issues/1361)) ([98d4bf9](https://github.com/loopingz/webda.io/commit/98d4bf98a6b551303eed76c2d00f118509053f1f))
* **core:** do not report a parameter with a default as missing ([#1404](https://github.com/loopingz/webda.io/issues/1404)) ([23860b1](https://github.com/loopingz/webda.io/commit/23860b19c430f173f12114c63f80640c1efc720f)), refs [#1165](https://github.com/loopingz/webda.io/issues/1165)
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** rotate the CryptoService keys and end their lifespan ([#1325](https://github.com/loopingz/webda.io/issues/1325)) ([cfaba54](https://github.com/loopingz/webda.io/commit/cfaba5490ef3056866acf3be729a311ca528d2f5))
* **core:** serve the binaries streamed by the framework as downloads ([#1323](https://github.com/loopingz/webda.io/issues/1323)) ([510555a](https://github.com/loopingz/webda.io/commit/510555a9b8055cce1075bbf1d56e5f1b31225514))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **fs:** validate the binary hash before building a storage path ([#1318](https://github.com/loopingz/webda.io/issues/1318)) ([816b2dc](https://github.com/loopingz/webda.io/commit/816b2dc3975fb3aece9e125a5c58b6a45b57bbc3))
* **gcp,async,amqp,fs,core:** give failed messages back, relaunch stuck actions, check dead-letter queues ([#1434](https://github.com/loopingz/webda.io/issues/1434)) ([635bc66](https://github.com/loopingz/webda.io/commit/635bc661c2f28376e97bce0508e50cc4d6fc2e07))
* **gcp,azure,fs:** never remove a content another object is attaching ([#1339](https://github.com/loopingz/webda.io/issues/1339)) ([1380201](https://github.com/loopingz/webda.io/commit/1380201503e3f6602184489d70f0871157f6f640))
* **gcp,models:** sort Firestore queries as the store contract says, without a skip ([#1432](https://github.com/loopingz/webda.io/issues/1432)) ([5213260](https://github.com/loopingz/webda.io/commit/52132605cd9f24ca731e3ffc4609a23406019404))
* **gcp:** Firestore pages start after the last document read ([#1449](https://github.com/loopingz/webda.io/issues/1449)) ([19ebc4e](https://github.com/loopingz/webda.io/commit/19ebc4ed0273097b57a623f1dfd2effe56fc834e))
* **models,azure,kubernetes,aws,offline:** writes without condition retry until stored, Cosmos ties by key, a budget for the replay lookup ([#1444](https://github.com/loopingz/webda.io/issues/1444)) ([abe5a67](https://github.com/loopingz/webda.io/commit/abe5a67d68abc41406e7a659897d05b07e461e8c))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **oci,oauth,gcp:** guard the requests to addresses the application did not choose ([#1332](https://github.com/loopingz/webda.io/issues/1332)) ([bc50d1f](https://github.com/loopingz/webda.io/commit/bc50d1fad0b63508e8fa6064818dace06d5d29f4))
* **ql:** match LIKE in linear time and bound the work of a query ([#1346](https://github.com/loopingz/webda.io/issues/1346)) ([d0ce7d7](https://github.com/loopingz/webda.io/commit/d0ce7d7d7ead707d82f916d4f288c41bd91c2a95))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))
* **security:** safe patterns, credentialed CORS, upload limits and the other review findings ([#1418](https://github.com/loopingz/webda.io/issues/1418)) ([787c604](https://github.com/loopingz/webda.io/commit/787c604c27041dcd0cb8441341810360c0b692a7))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** bound the work of a client query, and never skip an object between pages ([#1354](https://github.com/loopingz/webda.io/issues/1354)) ([968cc39](https://github.com/loopingz/webda.io/commit/968cc39731fa4130bba02d4125b28fbf5ba66944))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/bench bumped to 4.0.0-rc.3
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>google-auth: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/google-auth-v4.0.0-rc.2...google-auth-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **auth,fail2ban:** with several instances, map both models to a store that they share. The failures counted before the upgrade are dropped.
* **oauth:** a custom login page must honour `prompt=login`, and the other redirect schemes go in `registrationRedirectPatterns`.
* **auth:** the pages that link an account through the login url add `link=1`, and a certificate needs an existing user.
* **core:** build the modules again and read the warnings of the start. An application without `webda.namespace` serves its own models, and no longer the ones of the framework.
* **oauth,auth:** `issuer` is required on the `OAuthServer`, and `redirect_uri` on the OAuth providers, outside a loopback host. List `webda-cli` in `clients` to keep the device flow of the command line.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **auth,fail2ban:** count the failed logins of all the instances together ([#1379](https://github.com/loopingz/webda.io/issues/1379)) ([bb62c0a](https://github.com/loopingz/webda.io/commit/bb62c0ad96e35f78ef5c61daa715a35ddea36e56))
* **auth:** link an account only on request and refuse the deleted users ([#1373](https://github.com/loopingz/webda.io/issues/1373)) ([521d15f](https://github.com/loopingz/webda.io/commit/521d15f4e1210e76998b6c7de46d4cb07038fe20))
* **core:** apply every exclusion and every permission rule of a model ([#1361](https://github.com/loopingz/webda.io/issues/1361)) ([98d4bf9](https://github.com/loopingz/webda.io/commit/98d4bf98a6b551303eed76c2d00f118509053f1f))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **oauth,auth:** take the public urls from the configuration and narrow the device flow ([#1337](https://github.com/loopingz/webda.io/issues/1337)) ([8033922](https://github.com/loopingz/webda.io/commit/80339220e53b78a275d010e48f5381fa3f834d12))
* **oauth:** honour the requests for a new login and check the unknown clients ([#1376](https://github.com/loopingz/webda.io/issues/1376)) ([45e9d36](https://github.com/loopingz/webda.io/commit/45e9d36f4be90221fd737bcd69a7dc976863f49d))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/auth bumped to 4.0.0-rc.3
    * @webda/core bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/content-mapper bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
</details>

<details><summary>graphql: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/graphql-v4.0.0-rc.2...graphql-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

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
</details>

<details><summary>grpc: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/grpc-v4.0.0-rc.2...grpc-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** await the listeners of the operation events and complete the audit entry ([#1394](https://github.com/loopingz/webda.io/issues/1394))
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **core,postgres,runtime:** `/ready` stays at 200 with `degraded: true` while the connection is lost, a NUL character is a 400, and each process has its own identifier in the cluster.
* **core:** a large invalid input gets its first error only, and a validation that takes too long is a 503.
* **core,auth:** an application with several authorities and a name as `identityField` does not start without `authorities`. The alias `""` keeps the accounts already linked.
* **oauth:** a custom login page must honour `prompt=login`, and the other redirect schemes go in `registrationRedirectPatterns`.
* **fail2ban:** `404-scan` is no longer a default rule: add `NOT_FOUND_SCAN_RULE` to `rules`. A custom storage sees networks as keys, and its `increment` must be atomic.
* **core,graphql,grpc,mcp:** a client with an access token must renew it and connect again. The authorizers are called again during a stream, with `renewal: true`, and a cleanup after the end of a session uses `runAsSystem`.
* **grpc,sdk:** generate the gRPC clients again with the new `.proto` file. An empty list or map keeps the stored one, unless `update_mask` names it.
* **core,grpc:** a message that is refused ends the input with a client error, after the messages before it.
* **grpc,aws,core:** an HTTP API or a function URL needs the payload format 1.0, an unknown Lambda event fails the invocation, and a unary gRPC call without a message is `UNIMPLEMENTED`.
* **grpc,core:** behind a proxy, set `trustedProxies` on the `HttpServer`: its anonymous callers share the limits of one address otherwise, and forwarded metadata is refused.
* **core:** the API contracts of a model that declares the return type of its `toDTO()` or `toJSON()` follow it.
* **core:** refuse a request whose body cannot be read ([#1309](https://github.com/loopingz/webda.io/issues/1309))
* **core:** stop serving the operations a transport excludes ([#1312](https://github.com/loopingz/webda.io/issues/1312))
* **core:** authorize an operation before reading its input ([#1311](https://github.com/loopingz/webda.io/issues/1311))
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** await the listeners of the operation events and complete the audit entry ([#1394](https://github.com/loopingz/webda.io/issues/1394)) ([464dc9e](https://github.com/loopingz/webda.io/commit/464dc9e959b590229f53211da724d68a0c3689f4))
* **core:** keep models and operations out of the domain with @Restrict ([#1276](https://github.com/loopingz/webda.io/issues/1276)) ([c8bbd7b](https://github.com/loopingz/webda.io/commit/c8bbd7b6d0b87225493089925b001d7fe4ecd277))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **core,auth:** tie a client certificate to its authority and refuse the revoked ones ([#1375](https://github.com/loopingz/webda.io/issues/1375)) ([dcdc77a](https://github.com/loopingz/webda.io/commit/dcdc77ac73fdb8c33be6e95ed2859f721ad78a6e))
* **core,graphql,grpc,mcp:** end the open connections with their session ([#1366](https://github.com/loopingz/webda.io/issues/1366)) ([c7aeff0](https://github.com/loopingz/webda.io/commit/c7aeff04572564e8375631aafa4a3e5e68a55ef9))
* **core,grpc:** sanitize the messages of a streamed input ([#1362](https://github.com/loopingz/webda.io/issues/1362)) ([6f89833](https://github.com/loopingz/webda.io/commit/6f8983339878ee104872499f927ef92a971d99ca))
* **core,postgres,runtime:** recover each instance after a lost connection ([#1382](https://github.com/loopingz/webda.io/issues/1382)) ([dd0338d](https://github.com/loopingz/webda.io/commit/dd0338d6b3a513aa89a3214434f392f1e83a568b))
* **core:** apply the access options of a model action ([#1295](https://github.com/loopingz/webda.io/issues/1295)) ([f2bfee6](https://github.com/loopingz/webda.io/commit/f2bfee6c7e609e903514f5d950f4803b4698e86d))
* **core:** ask the operation authorizers for streamed input ([#1287](https://github.com/loopingz/webda.io/issues/1287)) ([86efadf](https://github.com/loopingz/webda.io/commit/86efadf992fa7957555a1bfe364f5611dc4386c5))
* **core:** authorize an operation before reading its input ([#1311](https://github.com/loopingz/webda.io/issues/1311)) ([4ef99e9](https://github.com/loopingz/webda.io/commit/4ef99e966d70f42f0c176978cc243f68fc261257))
* **core:** check an operation in the context of its caller ([#1285](https://github.com/loopingz/webda.io/issues/1285)) ([166091c](https://github.com/loopingz/webda.io/commit/166091cf7a6c15626621ecb358b633540b0b0e59))
* **core:** limit a client query to the attributes the model returns ([#1307](https://github.com/loopingz/webda.io/issues/1307)) ([17e6eb6](https://github.com/loopingz/webda.io/commit/17e6eb663ce47a9c6c0f97e75c290a40435deef3))
* **core:** limit the time and the memory of an input validation ([#1378](https://github.com/loopingz/webda.io/issues/1378)) ([7278a83](https://github.com/loopingz/webda.io/commit/7278a83ef9e8646a25ae7a328e16a26b9907ea9d))
* **core:** read a request body in time proportional to its size ([#1310](https://github.com/loopingz/webda.io/issues/1310)) ([e5fedac](https://github.com/loopingz/webda.io/commit/e5fedac266df1fa5ec5eafc4abc41c5b0a3dab96))
* **core:** refuse a request whose body cannot be read ([#1309](https://github.com/loopingz/webda.io/issues/1309)) ([ded409f](https://github.com/loopingz/webda.io/commit/ded409f55fe5cc6756c37f80f296c23b93ebd5bf))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** stop serving the operations a transport excludes ([#1312](https://github.com/loopingz/webda.io/issues/1312)) ([54feba9](https://github.com/loopingz/webda.io/commit/54feba95ad33bbfe4bf3a2421e8865c92a5130cb))
* **fail2ban:** count reported authentication failures, bound the CAPTCHA attempts, let operators act on bans ([#1334](https://github.com/loopingz/webda.io/issues/1334)) ([fdcacf7](https://github.com/loopingz/webda.io/commit/fdcacf771ed765a776ccb07f5c48f5bec38e75ab))
* **grpc,aws,core:** never take an interrupted input or an unknown event for a normal request ([#1357](https://github.com/loopingz/webda.io/issues/1357)) ([9c79cc0](https://github.com/loopingz/webda.io/commit/9c79cc0a045fff4f1b2617eedd9503de537805c6))
* **grpc,core:** end the calls that wait forever and share the service between its clients ([#1347](https://github.com/loopingz/webda.io/issues/1347)) ([8a88cbe](https://github.com/loopingz/webda.io/commit/8a88cbe1d3054e630a9279ff1c54174b6f5da98f))
* **grpc,sdk:** keep the attributes a gRPC client did not send ([#1363](https://github.com/loopingz/webda.io/issues/1363)) ([8e729be](https://github.com/loopingz/webda.io/commit/8e729be87079a4ca530c449517e8945c781e8565))
* **grpc:** give models an output message for what operations return ([#1260](https://github.com/loopingz/webda.io/issues/1260)) ([1415ea6](https://github.com/loopingz/webda.io/commit/1415ea6c98a381842e7cdc8cf67a8eb330f780a7))
* **grpc:** only serve the operations exposed on gRPC ([95f971e](https://github.com/loopingz/webda.io/commit/95f971e2ba051ef4101096901fe1a131f2854ea8))
* **oauth:** honour the requests for a new login and check the unknown clients ([#1376](https://github.com/loopingz/webda.io/issues/1376)) ([45e9d36](https://github.com/loopingz/webda.io/commit/45e9d36f4be90221fd737bcd69a7dc976863f49d))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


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
</details>

<details><summary>hawk: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/hawk-v4.0.0-rc.2...hawk-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **security:** website '*' no longer allows credentials; a regex: origin cannot use backreferences, lookaround nor word boundaries; OriginFilter and WebsiteOriginFilter are removed.
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **auth:** the pages that link an account through the login url add `link=1`, and a certificate needs an existing user.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **auth,hawk,ql:** `field != value` no longer returns the objects without the field: add `OR field IS NULL`. `User` has two more attributes, `getApiKey()` loses its cache parameter and `checkNonce()` returns a promise.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **core:** schedule `webda crypto reencrypt` once per rotation period, or set `retireWithoutReencryption`. A token or a session that lives longer than `keyLifespan` needs a higher value.
* **core:** a state-changing request whose `Origin` is not the API's own nor an allowed one is refused with 403 whatever the session, unless it only carries a Bearer token or a Hawk signature. `csrfOrigins` takes exact origins, not regular expressions.
* **core:** the API contracts of a model that declares the return type of its `toDTO()` or `toJSON()` follow it.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* the `_` attributes of the framework models (`_user`, `_avatar`...) leave their Input schema and the `__` ones (`__profile`, `__data`...) their Input and Output schemas. The generated contracts (OpenAPI, gRPC) change accordingly.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* [@server](https://github.com/server)Only attributes, and annotations for the _ and __ prefixes ([#1261](https://github.com/loopingz/webda.io/issues/1261)) ([2101538](https://github.com/loopingz/webda.io/commit/2101538b1dbd599efea00c9ff49d6f0b1a0aa287))
* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **auth,hawk,ql:** harden the second factor, the Hawk signatures and the comparisons of absent values ([#1333](https://github.com/loopingz/webda.io/issues/1333)) ([ce1fe48](https://github.com/loopingz/webda.io/commit/ce1fe48d89d3bb8b95b31f09097a1f790b4064dc))
* **auth:** link an account only on request and refuse the deleted users ([#1373](https://github.com/loopingz/webda.io/issues/1373)) ([521d15f](https://github.com/loopingz/webda.io/commit/521d15f4e1210e76998b6c7de46d4cb07038fe20))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,tests:** two races behind flaky tests, and tests that depended on the speed of the machine ([#1450](https://github.com/loopingz/webda.io/issues/1450)) ([259a86c](https://github.com/loopingz/webda.io/commit/259a86cd0f055419ef9951079617ef9b283fffa2))
* **core:** check the origin of every request that can use ambient credentials ([#1329](https://github.com/loopingz/webda.io/issues/1329)) ([a6b5ec2](https://github.com/loopingz/webda.io/commit/a6b5ec21b5ff1f36436ac00c736675813670431a))
* **core:** limit a client query to the attributes the model returns ([#1307](https://github.com/loopingz/webda.io/issues/1307)) ([17e6eb6](https://github.com/loopingz/webda.io/commit/17e6eb663ce47a9c6c0f97e75c290a40435deef3))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** rotate the CryptoService keys and end their lifespan ([#1325](https://github.com/loopingz/webda.io/issues/1325)) ([cfaba54](https://github.com/loopingz/webda.io/commit/cfaba5490ef3056866acf3be729a311ca528d2f5))
* **hawk:** refuse again a request that the first check refused ([#1364](https://github.com/loopingz/webda.io/issues/1364)) ([b34e017](https://github.com/loopingz/webda.io/commit/b34e01736d446fcbc31420db9b0da4e331632b0f))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* review findings before rc3 (operation results, configuration, dry run, AMQP, scheduler, masking, Hawk, docs) ([#1409](https://github.com/loopingz/webda.io/issues/1409)) ([a31391b](https://github.com/loopingz/webda.io/commit/a31391bcfe61d648f791ad9c49fdaf2f2782265c))
* **security:** safe patterns, credentialed CORS, upload limits and the other review findings ([#1418](https://github.com/loopingz/webda.io/issues/1418)) ([787c604](https://github.com/loopingz/webda.io/commit/787c604c27041dcd0cb8441341810360c0b692a7))
* **utils,hawk,core,aws,gcp:** bound pattern matching, endpoints, password length and protected list items ([#1436](https://github.com/loopingz/webda.io/issues/1436)) ([bc70331](https://github.com/loopingz/webda.io/commit/bc70331a125e021f0fc44cd5ba56282468faba1b))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-rc.3
    * @webda/core bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>iam: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/iam-v4.0.0-rc.2...iam-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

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
</details>

<details><summary>kubernetes: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/kubernetes-v4.0.0-rc.2...kubernetes-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **async:** a custom runner that executes the jobs inside the worker returns `true` from `runsInWorker()`. Stop the workers of the previous version before the update.
* **kubernetes:** apply the new definitions, stop the earlier version, then start this one with
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **serialize,core,kubernetes,workflow:** `KubeRunner` needs the right to create the Secrets and to delete the Jobs in their namespace.
* **auth,hawk,ql:** `field != value` no longer returns the objects without the field: add `OR field IS NULL`. `User` has two more attributes, `getApiKey()` loses its cache parameter and `checkNonce()` returns a promise.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **auth,core:** the earlier versions cannot check a scrypt hash: start with `hashing: { "algorithm": "bcrypt" }` to be able to go back. A login older than `reauthMaxAge` gets `REAUTHENTICATION_REQUIRED`, and `User.email` is read-only for the clients.
* **core,models:** an application whose persistence file cannot be read no longer starts, and the file is left as it is.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **core:** schedule `webda crypto reencrypt` once per rotation period, or set `retireWithoutReencryption`. A token or a session that lives longer than `keyLifespan` needs a higher value.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **kubernetes:** opt-in Cloud Run readiness probe, startup probe documented as the deployer's choice ([#1271](https://github.com/loopingz/webda.io/issues/1271)) ([e5e4fe0](https://github.com/loopingz/webda.io/commit/e5e4fe0e0cf4a19ed68ccf2e5965f6200a8c9a4a))
* **models:** [@created](https://github.com/created)At and [@updated](https://github.com/updated)At attributes set by the repository ([#1272](https://github.com/loopingz/webda.io/issues/1272)) ([ac10830](https://github.com/loopingz/webda.io/commit/ac108309cb50f6c65cd391101dc04668b02f2874)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **async:** run a queued job once and end the ones whose worker is lost ([#1374](https://github.com/loopingz/webda.io/issues/1374)) ([5fa1dd6](https://github.com/loopingz/webda.io/commit/5fa1dd649c0df7914a78e6b9f2a58961e3c9c95b))
* **auth,core:** an email address belongs to who proved it, and a login flood no longer locks its owner out ([#1353](https://github.com/loopingz/webda.io/issues/1353)) ([62287f0](https://github.com/loopingz/webda.io/commit/62287f0cb5e4a4afc2ca44e297ae1bb23d10b930))
* **auth,hawk,ql:** harden the second factor, the Hawk signatures and the comparisons of absent values ([#1333](https://github.com/loopingz/webda.io/issues/1333)) ([ce1fe48](https://github.com/loopingz/webda.io/commit/ce1fe48d89d3bb8b95b31f09097a1f790b4064dc))
* **aws,offline,models,kubernetes,valkey:** DynamoDB indexes that lose no item, a bounded change log, key page tokens ([#1439](https://github.com/loopingz/webda.io/issues/1439)) ([f60cf7a](https://github.com/loopingz/webda.io/commit/f60cf7a39dba421fa15b098780feebd2399b6716))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,kubernetes:** lead crons and migrations with a named lease on a replica that runs them ([#1421](https://github.com/loopingz/webda.io/issues/1421)) ([524a816](https://github.com/loopingz/webda.io/commit/524a8160eef9cc7ec20f3a0453f325b62b68ccbc))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,models:** refuse ambiguous primary keys and unreadable persistence files ([#1359](https://github.com/loopingz/webda.io/issues/1359)) ([c93c737](https://github.com/loopingz/webda.io/commit/c93c737a4089b8d1bd6e7ec1c83e2139d17b1f2b))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** rotate the CryptoService keys and end their lifespan ([#1325](https://github.com/loopingz/webda.io/issues/1325)) ([cfaba54](https://github.com/loopingz/webda.io/commit/cfaba5490ef3056866acf3be729a311ca528d2f5))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **kubernetes:** treat a resource as user input and reduce the rights of the workloads ([#1370](https://github.com/loopingz/webda.io/issues/1370)) ([3c40505](https://github.com/loopingz/webda.io/commit/3c40505aed201af2294ecfebe122010aad09778c))
* **models,azure,kubernetes,aws,offline:** writes without condition retry until stored, Cosmos ties by key, a budget for the replay lookup ([#1444](https://github.com/loopingz/webda.io/issues/1444)) ([abe5a67](https://github.com/loopingz/webda.io/commit/abe5a67d68abc41406e7a659897d05b07e461e8c))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))
* **serialize,core,kubernetes,workflow:** read messages and stored objects as data only ([#1356](https://github.com/loopingz/webda.io/issues/1356)) ([9addd13](https://github.com/loopingz/webda.io/commit/9addd138420ecceca207d83d433a95fdae830e21))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/async bumped to 4.0.0-rc.3
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>mailer: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/mailer-v4.0.0-rc.2...mailer-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **mailer:** build the precompiled templates again, name the props that hold HTML in `UnescapedProps`, and copy a remote stylesheet into the templates folder.
* **core:** `Ident.normalizeEmail()` throws `INVALID_EMAIL` for anything else, and `Webda/Mailer` reads each string as one mailbox: give an array for several.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **core:** accept an email only when it is exactly one address ([#1324](https://github.com/loopingz/webda.io/issues/1324)) ([30bdcec](https://github.com/loopingz/webda.io/commit/30bdcecbb5441f4050fb682c99256133f60c35e5))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **mailer:** escape precompiled mail placeholders and inline only local stylesheets ([#1331](https://github.com/loopingz/webda.io/issues/1331)) ([a82dcd3](https://github.com/loopingz/webda.io/commit/a82dcd34a8ea9d97d639ad315aa1b505b5e40ef9))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/templates bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
</details>

<details><summary>mcp: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/mcp-v4.0.0-rc.2...mcp-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** await the listeners of the operation events and complete the audit entry ([#1394](https://github.com/loopingz/webda.io/issues/1394))
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **core:** a large invalid input gets its first error only, and a validation that takes too long is a 503.
* **core,auth:** an application with several authorities and a name as `identityField` does not start without `authorities`. The alias `""` keeps the accounts already linked.
* **oauth:** a custom login page must honour `prompt=login`, and the other redirect schemes go in `registrationRedirectPatterns`.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **fail2ban:** `404-scan` is no longer a default rule: add `NOT_FOUND_SCAN_RULE` to `rules`. A custom storage sees networks as keys, and its `increment` must be atomic.
* **core,graphql,grpc,mcp:** a client with an access token must renew it and connect again. The authorizers are called again during a stream, with `renewal: true`, and a cleanup after the end of a session uses `runAsSystem`.
* **core,grpc:** a message that is refused ends the input with a client error, after the messages before it.
* **auth,core:** the earlier versions cannot check a scrypt hash: start with `hashing: { "algorithm": "bcrypt" }` to be able to go back. A login older than `reauthMaxAge` gets `REAUTHENTICATION_REQUIRED`, and `User.email` is read-only for the clients.
* **core,aws,azure:** declare the proxies in `trustedProxies`, also in front of an `h2c` port and of the Lambda and Azure servers. These two answer 413 above `requestLimit`, 10 MB by default.
* **core:** the API contracts of a model that declares the return type of its `toDTO()` or `toJSON()` follow it.
* **core:** a rule that names an operation that is not registered stops the start of the application.
* **core:** refuse a request whose body cannot be read ([#1309](https://github.com/loopingz/webda.io/issues/1309))
* **core:** stop serving the operations a transport excludes ([#1312](https://github.com/loopingz/webda.io/issues/1312))
* **core:** authorize an operation before reading its input ([#1311](https://github.com/loopingz/webda.io/issues/1311))
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** await the listeners of the operation events and complete the audit entry ([#1394](https://github.com/loopingz/webda.io/issues/1394)) ([464dc9e](https://github.com/loopingz/webda.io/commit/464dc9e959b590229f53211da724d68a0c3689f4))
* **core:** keep models and operations out of the domain with @Restrict ([#1276](https://github.com/loopingz/webda.io/issues/1276)) ([c8bbd7b](https://github.com/loopingz/webda.io/commit/c8bbd7b6d0b87225493089925b001d7fe4ecd277))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **auth,core:** an email address belongs to who proved it, and a login flood no longer locks its owner out ([#1353](https://github.com/loopingz/webda.io/issues/1353)) ([62287f0](https://github.com/loopingz/webda.io/commit/62287f0cb5e4a4afc2ca44e297ae1bb23d10b930))
* **core,auth:** tie a client certificate to its authority and refuse the revoked ones ([#1375](https://github.com/loopingz/webda.io/issues/1375)) ([dcdc77a](https://github.com/loopingz/webda.io/commit/dcdc77ac73fdb8c33be6e95ed2859f721ad78a6e))
* **core,aws,azure:** take the origin of a request from its connection or its platform ([#1341](https://github.com/loopingz/webda.io/issues/1341)) ([cc129f4](https://github.com/loopingz/webda.io/commit/cc129f41448b983b425f116e672313dcf93821b8))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,graphql,grpc,mcp:** end the open connections with their session ([#1366](https://github.com/loopingz/webda.io/issues/1366)) ([c7aeff0](https://github.com/loopingz/webda.io/commit/c7aeff04572564e8375631aafa4a3e5e68a55ef9))
* **core,graphql,mcp:** one pipeline for queries, subscriptions and nested calls, with output validation in the tests ([#1425](https://github.com/loopingz/webda.io/issues/1425)) ([7f448a3](https://github.com/loopingz/webda.io/commit/7f448a3d6817aef2a1c017141d06135217abe6fa))
* **core,grpc:** sanitize the messages of a streamed input ([#1362](https://github.com/loopingz/webda.io/issues/1362)) ([6f89833](https://github.com/loopingz/webda.io/commit/6f8983339878ee104872499f927ef92a971d99ca))
* **core:** apply the access options of a model action ([#1295](https://github.com/loopingz/webda.io/issues/1295)) ([f2bfee6](https://github.com/loopingz/webda.io/commit/f2bfee6c7e609e903514f5d950f4803b4698e86d))
* **core:** authorize an operation before reading its input ([#1311](https://github.com/loopingz/webda.io/issues/1311)) ([4ef99e9](https://github.com/loopingz/webda.io/commit/4ef99e966d70f42f0c176978cc243f68fc261257))
* **core:** limit a client query to the attributes the model returns ([#1307](https://github.com/loopingz/webda.io/issues/1307)) ([17e6eb6](https://github.com/loopingz/webda.io/commit/17e6eb663ce47a9c6c0f97e75c290a40435deef3))
* **core:** limit the time and the memory of an input validation ([#1378](https://github.com/loopingz/webda.io/issues/1378)) ([7278a83](https://github.com/loopingz/webda.io/commit/7278a83ef9e8646a25ae7a328e16a26b9907ea9d))
* **core:** read a request body in time proportional to its size ([#1310](https://github.com/loopingz/webda.io/issues/1310)) ([e5fedac](https://github.com/loopingz/webda.io/commit/e5fedac266df1fa5ec5eafc4abc41c5b0a3dab96))
* **core:** refuse a request whose body cannot be read ([#1309](https://github.com/loopingz/webda.io/issues/1309)) ([ded409f](https://github.com/loopingz/webda.io/commit/ded409f55fe5cc6756c37f80f296c23b93ebd5bf))
* **core:** refuse to start on a rule that names no operation ([#1314](https://github.com/loopingz/webda.io/issues/1314)) ([eb15a47](https://github.com/loopingz/webda.io/commit/eb15a470e064f161a5010a24857629bb7c85c374))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** stop serving the operations a transport excludes ([#1312](https://github.com/loopingz/webda.io/issues/1312)) ([54feba9](https://github.com/loopingz/webda.io/commit/54feba95ad33bbfe4bf3a2421e8865c92a5130cb))
* **fail2ban:** count reported authentication failures, bound the CAPTCHA attempts, let operators act on bans ([#1334](https://github.com/loopingz/webda.io/issues/1334)) ([fdcacf7](https://github.com/loopingz/webda.io/commit/fdcacf771ed765a776ccb07f5c48f5bec38e75ab))
* **graphql:** read through the model operations, with a cross-transport parity test ([#1413](https://github.com/loopingz/webda.io/issues/1413)) ([fc71b1a](https://github.com/loopingz/webda.io/commit/fc71b1a8c04c91b3b55ff9f3c71e9ef37620760d))
* **mcp:** limit the calls and the unread answers of one caller ([#1377](https://github.com/loopingz/webda.io/issues/1377)) ([89c6cc3](https://github.com/loopingz/webda.io/commit/89c6cc33ae6a5cf4b6153a9aa977f68a89aad838))
* **oauth:** honour the requests for a new login and check the unknown clients ([#1376](https://github.com/loopingz/webda.io/issues/1376)) ([45e9d36](https://github.com/loopingz/webda.io/commit/45e9d36f4be90221fd737bcd69a7dc976863f49d))
* **offline,graphql,mcp,core:** sync applies the rules of the model operations, one authorization per subscription ([#1437](https://github.com/loopingz/webda.io/issues/1437)) ([fd15015](https://github.com/loopingz/webda.io/commit/fd150159dbda36b3d9c45219316887ecec49319d))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
  * peerDependencies
    * @webda/core bumped from ^4.0.0-beta.1 to ^4.0.0-rc.3
</details>

<details><summary>mock: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/mock-v4.0.0-rc.2...mock-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.

### Features

* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/models bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
  * peerDependencies
    * @webda/core bumped to 4.0.0-rc.3
</details>

<details><summary>models: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/models-v4.0.0-rc.2...models-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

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
</details>

<details><summary>mongo: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/mongo-v4.0.0-rc.2...mongo-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **auth,hawk,ql:** `field != value` no longer returns the objects without the field: add `OR field IS NULL`. `User` has two more attributes, `getApiKey()` loses its cache parameter and `checkNonce()` returns a promise.
* **core,graphql,grpc,mcp:** a client with an access token must renew it and connect again. The authorizers are called again during a stream, with `renewal: true`, and a cleanup after the end of a session uses `runAsSystem`.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **auth,core:** the earlier versions cannot check a scrypt hash: start with `hashing: { "algorithm": "bcrypt" }` to be able to go back. A login older than `reauthMaxAge` gets `REAUTHENTICATION_REQUIRED`, and `User.email` is read-only for the clients.
* **stores:** a query without `LIMIT` returns 1,000 objects at most, an empty page is not always the last one, and a client query beyond the limits is a 400. The subclasses of `SQLRepository` and the SQL dialects have new signatures.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **ql:** `LIKE` matches the whole value everywhere: write `'%adm%'` for a part of it, in the permission queries too. `ComparisonExpression.likeToRegex()` is replaced by `WebdaQL.likeMatch()`.
* **core:** schedule `webda crypto reencrypt` once per rotation period, or set `retireWithoutReencryption`. A token or a session that lives longer than `keyLifespan` needs a higher value.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **models:** [@created](https://github.com/created)At and [@updated](https://github.com/updated)At attributes set by the repository ([#1272](https://github.com/loopingz/webda.io/issues/1272)) ([ac10830](https://github.com/loopingz/webda.io/commit/ac108309cb50f6c65cd391101dc04668b02f2874)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **auth,core:** an email address belongs to who proved it, and a login flood no longer locks its owner out ([#1353](https://github.com/loopingz/webda.io/issues/1353)) ([62287f0](https://github.com/loopingz/webda.io/commit/62287f0cb5e4a4afc2ca44e297ae1bb23d10b930))
* **auth,hawk,ql:** harden the second factor, the Hawk signatures and the comparisons of absent values ([#1333](https://github.com/loopingz/webda.io/issues/1333)) ([ce1fe48](https://github.com/loopingz/webda.io/commit/ce1fe48d89d3bb8b95b31f09097a1f790b4064dc))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,graphql,grpc,mcp:** end the open connections with their session ([#1366](https://github.com/loopingz/webda.io/issues/1366)) ([c7aeff0](https://github.com/loopingz/webda.io/commit/c7aeff04572564e8375631aafa4a3e5e68a55ef9))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** rotate the CryptoService keys and end their lifespan ([#1325](https://github.com/loopingz/webda.io/issues/1325)) ([cfaba54](https://github.com/loopingz/webda.io/commit/cfaba5490ef3056866acf3be729a311ca528d2f5))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **models,azure,kubernetes,aws,offline:** writes without condition retry until stored, Cosmos ties by key, a budget for the replay lookup ([#1444](https://github.com/loopingz/webda.io/issues/1444)) ([abe5a67](https://github.com/loopingz/webda.io/commit/abe5a67d68abc41406e7a659897d05b07e461e8c))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **ql:** match LIKE in linear time and bound the work of a query ([#1346](https://github.com/loopingz/webda.io/issues/1346)) ([d0ce7d7](https://github.com/loopingz/webda.io/commit/d0ce7d7d7ead707d82f916d4f288c41bd91c2a95))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** bound the work of a client query, and never skip an object between pages ([#1354](https://github.com/loopingz/webda.io/issues/1354)) ([968cc39](https://github.com/loopingz/webda.io/commit/968cc39731fa4130bba02d4125b28fbf5ba66944))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/bench bumped to 4.0.0-rc.3
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>oauth: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/oauth-v4.0.0-rc.2...oauth-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **auth,fail2ban:** with several instances, map both models to a store that they share. The failures counted before the upgrade are dropped.
* **oauth:** a custom login page must honour `prompt=login`, and the other redirect schemes go in `registrationRedirectPatterns`.
* **auth:** the pages that link an account through the login url add `link=1`, and a certificate needs an existing user.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **oauth,auth:** `issuer` is required on the `OAuthServer`, and `redirect_uri` on the OAuth providers, outside a loopback host. List `webda-cli` in `clients` to keep the device flow of the command line.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **auth,core:** the earlier versions cannot check a scrypt hash: start with `hashing: { "algorithm": "bcrypt" }` to be able to go back. A login older than `reauthMaxAge` gets `REAUTHENTICATION_REQUIRED`, and `User.email` is read-only for the clients.
* **core:** stop every instance of the previous version before starting this one: it cannot read what this one writes. The `local` and `password` encrypters refuse their former format until `webda config encrypt --upgrade`.
* **oci,oauth,gcp:** a registry with a private address needs `allowedRegistryNetworks`, an attribute holds 100 binaries unless `maxBinaries` is raised, and a client that uploads directly to Google Cloud Storage calls `complete`.
* **core:** the API contracts of a model that declares the return type of its `toDTO()` or `toJSON()` follow it.
* **core:** a rule that names an operation that is not registered stops the start of the application.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **core:** warn about the parameters of a service that its schema refuses ([#1395](https://github.com/loopingz/webda.io/issues/1395)) ([8b6e92d](https://github.com/loopingz/webda.io/commit/8b6e92d2e19167498980c8b8b6b516a59833527f))
* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Bug Fixes

* **auth,core:** an email address belongs to who proved it, and a login flood no longer locks its owner out ([#1353](https://github.com/loopingz/webda.io/issues/1353)) ([62287f0](https://github.com/loopingz/webda.io/commit/62287f0cb5e4a4afc2ca44e297ae1bb23d10b930))
* **auth,fail2ban:** count the failed logins of all the instances together ([#1379](https://github.com/loopingz/webda.io/issues/1379)) ([bb62c0a](https://github.com/loopingz/webda.io/commit/bb62c0ad96e35f78ef5c61daa715a35ddea36e56))
* **auth:** link an account only on request and refuse the deleted users ([#1373](https://github.com/loopingz/webda.io/issues/1373)) ([521d15f](https://github.com/loopingz/webda.io/commit/521d15f4e1210e76998b6c7de46d4cb07038fe20))
* **compiler:** export the access rules of the operations ([b5ce394](https://github.com/loopingz/webda.io/commit/b5ce394446f4a0cced1c62ebb2980aeb4e6f03ca))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core:** do not report a parameter with a default as missing ([#1404](https://github.com/loopingz/webda.io/issues/1404)) ([23860b1](https://github.com/loopingz/webda.io/commit/23860b19c430f173f12114c63f80640c1efc720f)), refs [#1165](https://github.com/loopingz/webda.io/issues/1165)
* **core:** limit a client query to the attributes the model returns ([#1307](https://github.com/loopingz/webda.io/issues/1307)) ([17e6eb6](https://github.com/loopingz/webda.io/commit/17e6eb663ce47a9c6c0f97e75c290a40435deef3))
* **core:** refuse to start on a rule that names no operation ([#1314](https://github.com/loopingz/webda.io/issues/1314)) ([eb15a47](https://github.com/loopingz/webda.io/commit/eb15a470e064f161a5010a24857629bb7c85c374))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** separate the uses of the CryptoService keys and protect the stored ones ([#1345](https://github.com/loopingz/webda.io/issues/1345)) ([df8a2c1](https://github.com/loopingz/webda.io/commit/df8a2c1cfecf369ff3179fceda9ab01c0196d61f))
* **oauth,auth:** take the public urls from the configuration and narrow the device flow ([#1337](https://github.com/loopingz/webda.io/issues/1337)) ([8033922](https://github.com/loopingz/webda.io/commit/80339220e53b78a275d010e48f5381fa3f834d12))
* **oauth:** honour the requests for a new login and check the unknown clients ([#1376](https://github.com/loopingz/webda.io/issues/1376)) ([45e9d36](https://github.com/loopingz/webda.io/commit/45e9d36f4be90221fd737bcd69a7dc976863f49d))
* **oci,oauth,gcp:** guard the requests to addresses the application did not choose ([#1332](https://github.com/loopingz/webda.io/issues/1332)) ([bc50d1f](https://github.com/loopingz/webda.io/commit/bc50d1fad0b63508e8fa6064818dace06d5d29f4))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/auth bumped to 4.0.0-rc.3
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/content-mapper bumped to 4.0.0-rc.3
    * @webda/fs bumped to 4.0.0-rc.3
    * @webda/mcp bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>oci: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/oci-v4.0.0-rc.2...oci-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core,utils:** list the key files that the application needs in `keyFiles`. A YAML deployment is merged with the configuration, as in JSON: compare the result with `webda package --config-only -o <file>`.
* **oci,oauth,gcp:** a registry with a private address needs `allowedRegistryNetworks`, an attribute holds 100 binaries unless `maxBinaries` is raised, and a client that uploads directly to Google Cloud Storage calls `complete`.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **core,utils:** keep the key files out of a package and read YAML like JSON ([#1380](https://github.com/loopingz/webda.io/issues/1380)) ([66f46fb](https://github.com/loopingz/webda.io/commit/66f46fb5442f73727fa644104c7a82b6d9b7a906))
* **oci,oauth,gcp:** guard the requests to addresses the application did not choose ([#1332](https://github.com/loopingz/webda.io/issues/1332)) ([bc50d1f](https://github.com/loopingz/webda.io/commit/bc50d1fad0b63508e8fa6064818dace06d5d29f4))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>offline: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/offline-v4.0.0-rc.2...offline-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **security:** website '*' no longer allows credentials; a regex: origin cannot use backreferences, lookaround nor word boundaries; OriginFilter and WebsiteOriginFilter are removed.
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **core:** a large invalid input gets its first error only, and a validation that takes too long is a 503.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **core:** build the modules again and read the warnings of the start. An application without `webda.namespace` serves its own models, and no longer the ones of the framework.
* **core:** a client must send the real parent, not a placeholder. Declare the parent optional where an object may have none; the stored objects without their required parent are not found by the nested routes.
* **core:** a link to a missing or unreadable object is a 400: list the exceptions in `getUnverifiedLinks()`. Add `"additionalProperties": true` to a hand-written schema that accepts unknown properties.
* **offline:** add `getTombstoneAttributes()` to every synced model, or its clients learn of a deletion at their next resync only.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **stores:** a query without `LIMIT` returns 1,000 objects at most, an empty page is not always the last one, and a client query beyond the limits is a 400. The subclasses of `SQLRepository` and the SQL dialects have new signatures.
* **core,offline,iam:** correct the unknown entries of `models`, after moving their objects from the default store. A markdown text over 262,144 characters is refused unless `maxMarkdownLength` is raised.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **ql:** `LIKE` matches the whole value everywhere: write `'%adm%'` for a part of it, in the permission queries too. `ComparisonExpression.likeToRegex()` is replaced by `WebdaQL.likeMatch()`.
* **versioning,offline:** patch() refuses a delta that diff() cannot have produced, and documents over the size and depth limits are refused.
* **core:** the API contracts of a model that declares the return type of its `toDTO()` or `toJSON()` follow it.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** keep models and operations out of the domain with @Restrict ([#1276](https://github.com/loopingz/webda.io/issues/1276)) ([c8bbd7b](https://github.com/loopingz/webda.io/commit/c8bbd7b6d0b87225493089925b001d7fe4ecd277))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** toDTOAsync() for a public form that reads other objects ([#1408](https://github.com/loopingz/webda.io/issues/1408)) ([d2fa8ca](https://github.com/loopingz/webda.io/commit/d2fa8cac242d68e4bf0ed63fb063451fff55b147))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **aws,offline,models,kubernetes,valkey:** DynamoDB indexes that lose no item, a bounded change log, key page tokens ([#1439](https://github.com/loopingz/webda.io/issues/1439)) ([f60cf7a](https://github.com/loopingz/webda.io/commit/f60cf7a39dba421fa15b098780feebd2399b6716))
* **compiler:** export the access rules of the operations ([b5ce394](https://github.com/loopingz/webda.io/commit/b5ce394446f4a0cced1c62ebb2980aeb4e6f03ca))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,offline,graphql,async:** one authorization per WebSocket call, sync keeps the error of an authorizer ([#1442](https://github.com/loopingz/webda.io/issues/1442)) ([74f90a6](https://github.com/loopingz/webda.io/commit/74f90a618aea7f662d33636dc81b99d146fa297a))
* **core,offline,iam:** report silent misconfigurations, bound the parsing of markdown, and keep offline changes ([#1360](https://github.com/loopingz/webda.io/issues/1360)) ([ea45ea8](https://github.com/loopingz/webda.io/commit/ea45ea84b8e8d5e9e750676f029d6fea43231097))
* **core,tests:** two races behind flaky tests, and tests that depended on the speed of the machine ([#1450](https://github.com/loopingz/webda.io/issues/1450)) ([259a86c](https://github.com/loopingz/webda.io/commit/259a86cd0f055419ef9951079617ef9b283fffa2))
* **core:** apply every exclusion and every permission rule of a model ([#1361](https://github.com/loopingz/webda.io/issues/1361)) ([98d4bf9](https://github.com/loopingz/webda.io/commit/98d4bf98a6b551303eed76c2d00f118509053f1f))
* **core:** check links, unknown properties and dry runs like the real call ([#1344](https://github.com/loopingz/webda.io/issues/1344)) ([f93b003](https://github.com/loopingz/webda.io/commit/f93b0039925e39b8df7a8774febdbe74b5be0703))
* **core:** drop the keys shadowing an Object.prototype member from client input ([#1266](https://github.com/loopingz/webda.io/issues/1266)) ([d8f0d67](https://github.com/loopingz/webda.io/commit/d8f0d67eca55e02c0ad94ef8e61b207a2df8b0ef))
* **core:** find an object only under the parents of its nested route, require the parent ([#1327](https://github.com/loopingz/webda.io/issues/1327)) ([79ea4ce](https://github.com/loopingz/webda.io/commit/79ea4ce4f432263340398e2fa3f134c82f3d0970))
* **core:** limit a client query to the attributes the model returns ([#1307](https://github.com/loopingz/webda.io/issues/1307)) ([17e6eb6](https://github.com/loopingz/webda.io/commit/17e6eb663ce47a9c6c0f97e75c290a40435deef3))
* **core:** limit the time and the memory of an input validation ([#1378](https://github.com/loopingz/webda.io/issues/1378)) ([7278a83](https://github.com/loopingz/webda.io/commit/7278a83ef9e8646a25ae7a328e16a26b9907ea9d))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **models,azure,kubernetes,aws,offline:** writes without condition retry until stored, Cosmos ties by key, a budget for the replay lookup ([#1444](https://github.com/loopingz/webda.io/issues/1444)) ([abe5a67](https://github.com/loopingz/webda.io/commit/abe5a67d68abc41406e7a659897d05b07e461e8c))
* **offline,core:** a banned sync client keeps its changes and waits, Sync.Watch refused as a call ([#1447](https://github.com/loopingz/webda.io/issues/1447)) ([c506830](https://github.com/loopingz/webda.io/commit/c506830f284a1a0019cce57031c6f6f5d98ad1be))
* **offline,graphql,mcp,core:** sync applies the rules of the model operations, one authorization per subscription ([#1437](https://github.com/loopingz/webda.io/issues/1437)) ([fd15015](https://github.com/loopingz/webda.io/commit/fd150159dbda36b3d9c45219316887ecec49319d))
* **offline:** apply pushed mutations through the model and pull only what the caller may read ([#1322](https://github.com/loopingz/webda.io/issues/1322)) ([fc6bdb1](https://github.com/loopingz/webda.io/commit/fc6bdb19df1ec3b582d3f3b02ac9551b83a51c71))
* **ql:** match LIKE in linear time and bound the work of a query ([#1346](https://github.com/loopingz/webda.io/issues/1346)) ([d0ce7d7](https://github.com/loopingz/webda.io/commit/d0ce7d7d7ead707d82f916d4f288c41bd91c2a95))
* **security:** safe patterns, credentialed CORS, upload limits and the other review findings ([#1418](https://github.com/loopingz/webda.io/issues/1418)) ([787c604](https://github.com/loopingz/webda.io/commit/787c604c27041dcd0cb8441341810360c0b692a7))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** bound the work of a client query, and never skip an object between pages ([#1354](https://github.com/loopingz/webda.io/issues/1354)) ([968cc39](https://github.com/loopingz/webda.io/commit/968cc39731fa4130bba02d4125b28fbf5ba66944))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))
* **versioning,offline:** check a delta against its document and bound its cost ([#1340](https://github.com/loopingz/webda.io/issues/1340)) ([2ff3942](https://github.com/loopingz/webda.io/commit/2ff39422eaf6d5b5d8b566d0b3934dd063e32fd7))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/versioning bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>oidc: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/oidc-v4.0.0-rc.2...oidc-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **oidc:** a configuration that trusts a whole private issuer adds `claims: {}`; the application does not start without `claims`.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **oidc,iam,auth:** give a `namespace` to each trusted issuer, rename the principals in the attachments and the conditions, the `deny` rules first, and rewrite the `allowedSubjects` that matched a part of the subject.
* **core,graphql,grpc,mcp:** a client with an access token must renew it and connect again. The authorizers are called again during a stream, with `renewal: true`, and a cleanup after the end of a session uses `runAsSystem`.
* **core:** schedule `webda crypto reencrypt` once per rotation period, or set `retireWithoutReencryption`. A token or a session that lives longer than `keyLifespan` needs a higher value.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,graphql,grpc,mcp:** end the open connections with their session ([#1366](https://github.com/loopingz/webda.io/issues/1366)) ([c7aeff0](https://github.com/loopingz/webda.io/commit/c7aeff04572564e8375631aafa4a3e5e68a55ef9))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** rotate the CryptoService keys and end their lifespan ([#1325](https://github.com/loopingz/webda.io/issues/1325)) ([cfaba54](https://github.com/loopingz/webda.io/commit/cfaba5490ef3056866acf3be729a311ca528d2f5))
* **oidc,iam,auth:** bind an application principal to the issuer of its token ([#1342](https://github.com/loopingz/webda.io/issues/1342)) ([1419c1f](https://github.com/loopingz/webda.io/commit/1419c1f4005150792b293158595754415f130e1b))
* **oidc:** require the claims of the trusted application issuers ([#1369](https://github.com/loopingz/webda.io/issues/1369)) ([e87137b](https://github.com/loopingz/webda.io/commit/e87137b853d04a0c6e3f83905d75b3d3fd869367))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/iam bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>otel: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/otel-v4.0.0-rc.2...otel-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **core,postgres,runtime:** `/ready` stays at 200 with `degraded: true` while the connection is lost, a NUL character is a 400, and each process has its own identifier in the cluster.
* **core:** build the modules again and read the warnings of the start. An application without `webda.namespace` serves its own models, and no longer the ones of the framework.
* **workout,core:** a value of the logs may be a marker, the next lines of a message start with ` |`, and the log files have the mode `0600`: set `mode` when another account reads them.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
* **workout,core:** remove credentials and personal data from the logs ([#1338](https://github.com/loopingz/webda.io/issues/1338)) ([6c7f53b](https://github.com/loopingz/webda.io/commit/6c7f53b0030dd73aaa493db8562fbcf1067c6ad4))


### Bug Fixes

* **compiler:** export the access rules of the operations ([b5ce394](https://github.com/loopingz/webda.io/commit/b5ce394446f4a0cced1c62ebb2980aeb4e6f03ca))
* **core,postgres,runtime:** recover each instance after a lost connection ([#1382](https://github.com/loopingz/webda.io/issues/1382)) ([dd0338d](https://github.com/loopingz/webda.io/commit/dd0338d6b3a513aa89a3214434f392f1e83a568b))
* **core:** apply every exclusion and every permission rule of a model ([#1361](https://github.com/loopingz/webda.io/issues/1361)) ([98d4bf9](https://github.com/loopingz/webda.io/commit/98d4bf98a6b551303eed76c2d00f118509053f1f))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>postgres: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/postgres-v4.0.0-rc.2...postgres-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **core,postgres,runtime:** `/ready` stays at 200 with `degraded: true` while the connection is lost, a NUL character is a 400, and each process has its own identifier in the cluster.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **serialize,core,kubernetes,workflow:** `KubeRunner` needs the right to create the Secrets and to delete the Jobs in their namespace.
* **auth,hawk,ql:** `field != value` no longer returns the objects without the field: add `OR field IS NULL`. `User` has two more attributes, `getApiKey()` loses its cache parameter and `checkNonce()` returns a promise.
* **core,graphql,grpc,mcp:** a client with an access token must renew it and connect again. The authorizers are called again during a stream, with `renewal: true`, and a cleanup after the end of a session uses `runAsSystem`.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **stores:** a query without `LIMIT` returns 1,000 objects at most, an empty page is not always the last one, and a client query beyond the limits is a 400. The subclasses of `SQLRepository` and the SQL dialects have new signatures.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **ql:** `LIKE` matches the whole value everywhere: write `'%adm%'` for a part of it, in the permission queries too. `ComparisonExpression.likeToRegex()` is replaced by `WebdaQL.likeMatch()`.
* **core:** schedule `webda crypto reencrypt` once per rotation period, or set `retireWithoutReencryption`. A token or a session that lives longer than `keyLifespan` needs a higher value.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** keep the ModelsMapped attributes with the Mapper service ([#1407](https://github.com/loopingz/webda.io/issues/1407)) ([98ecc7c](https://github.com/loopingz/webda.io/commit/98ecc7c0dce48ecf1caa736ecc0f4b5f5ddaf19b)), refs [#1257](https://github.com/loopingz/webda.io/issues/1257)
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **models:** [@created](https://github.com/created)At and [@updated](https://github.com/updated)At attributes set by the repository ([#1272](https://github.com/loopingz/webda.io/issues/1272)) ([ac10830](https://github.com/loopingz/webda.io/commit/ac108309cb50f6c65cd391101dc04668b02f2874)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* **sql:** add RelationalWebdaQL multi-hop LEFT JOIN, ORDER BY, and correlated EXISTS queries ([#1430](https://github.com/loopingz/webda.io/issues/1430)) ([3d37b53](https://github.com/loopingz/webda.io/commit/3d37b53f09d1efcda68a1bf81a083726bf0d2d82))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **amqp,async:** safe reconnection, dead-letter queues and schedulers that launch once ([#1414](https://github.com/loopingz/webda.io/issues/1414)) ([01d5b5c](https://github.com/loopingz/webda.io/commit/01d5b5ca63261ec82f7703dc3c355aecc44940fb))
* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **auth,hawk,ql:** harden the second factor, the Hawk signatures and the comparisons of absent values ([#1333](https://github.com/loopingz/webda.io/issues/1333)) ([ce1fe48](https://github.com/loopingz/webda.io/commit/ce1fe48d89d3bb8b95b31f09097a1f790b4064dc))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,graphql,grpc,mcp:** end the open connections with their session ([#1366](https://github.com/loopingz/webda.io/issues/1366)) ([c7aeff0](https://github.com/loopingz/webda.io/commit/c7aeff04572564e8375631aafa4a3e5e68a55ef9))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,postgres,runtime:** recover each instance after a lost connection ([#1382](https://github.com/loopingz/webda.io/issues/1382)) ([dd0338d](https://github.com/loopingz/webda.io/commit/dd0338d6b3a513aa89a3214434f392f1e83a568b))
* **core,tests:** two races behind flaky tests, and tests that depended on the speed of the machine ([#1450](https://github.com/loopingz/webda.io/issues/1450)) ([259a86c](https://github.com/loopingz/webda.io/commit/259a86cd0f055419ef9951079617ef9b283fffa2))
* **core,workflow,gcp,amqp,async:** default services with a boot cache, one stop contract for consumers ([#1446](https://github.com/loopingz/webda.io/issues/1446)) ([5856b75](https://github.com/loopingz/webda.io/commit/5856b75cae68692b8a5fc591531a4a60b1d50866))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** rotate the CryptoService keys and end their lifespan ([#1325](https://github.com/loopingz/webda.io/issues/1325)) ([cfaba54](https://github.com/loopingz/webda.io/commit/cfaba5490ef3056866acf3be729a311ca528d2f5))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **gcp,async,amqp,fs,core:** give failed messages back, relaunch stuck actions, check dead-letter queues ([#1434](https://github.com/loopingz/webda.io/issues/1434)) ([635bc66](https://github.com/loopingz/webda.io/commit/635bc661c2f28376e97bce0508e50cc4d6fc2e07))
* **models,azure,kubernetes,aws,offline:** writes without condition retry until stored, Cosmos ties by key, a budget for the replay lookup ([#1444](https://github.com/loopingz/webda.io/issues/1444)) ([abe5a67](https://github.com/loopingz/webda.io/commit/abe5a67d68abc41406e7a659897d05b07e461e8c))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **postgres:** support schema-qualified tables and never drop a table for a view ([#1253](https://github.com/loopingz/webda.io/issues/1253)) ([502d706](https://github.com/loopingz/webda.io/commit/502d70618204c09fc452c62d1be603661bb2ddba)), refs [#1236](https://github.com/loopingz/webda.io/issues/1236)
* **ql:** match LIKE in linear time and bound the work of a query ([#1346](https://github.com/loopingz/webda.io/issues/1346)) ([d0ce7d7](https://github.com/loopingz/webda.io/commit/d0ce7d7d7ead707d82f916d4f288c41bd91c2a95))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))
* **serialize,core,kubernetes,workflow:** read messages and stored objects as data only ([#1356](https://github.com/loopingz/webda.io/issues/1356)) ([9addd13](https://github.com/loopingz/webda.io/commit/9addd138420ecceca207d83d433a95fdae830e21))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** bound the work of a client query, and never skip an object between pages ([#1354](https://github.com/loopingz/webda.io/issues/1354)) ([968cc39](https://github.com/loopingz/webda.io/commit/968cc39731fa4130bba02d4125b28fbf5ba66944))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/sql bumped to 4.0.0-rc.3
    * @webda/sql-schema bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/bench bumped to 4.0.0-rc.3
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>ql: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/ql-v4.0.0-rc.2...ql-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** keys set to undefined were ignored, they have to be left out.
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **auth,hawk,ql:** `field != value` no longer returns the objects without the field: add `OR field IS NULL`. `User` has two more attributes, `getApiKey()` loses its cache parameter and `checkNonce()` returns a promise.
* **ql:** `LIKE` matches the whole value everywhere: write `'%adm%'` for a part of it, in the permission queries too. `ComparisonExpression.likeToRegex()` is replaced by `WebdaQL.likeMatch()`.

### Features

* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
* **models:** load the links of a model with a typed hydrate option ([#1388](https://github.com/loopingz/webda.io/issues/1388)) ([50588b9](https://github.com/loopingz/webda.io/commit/50588b9c8c9866cd498f5f13a0173c6f4fc94149))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))


### Bug Fixes

* **auth,hawk,ql:** harden the second factor, the Hawk signatures and the comparisons of absent values ([#1333](https://github.com/loopingz/webda.io/issues/1333)) ([ce1fe48](https://github.com/loopingz/webda.io/commit/ce1fe48d89d3bb8b95b31f09097a1f790b4064dc))
* **content-mapper:** refuse a value interpolated between quotes in a query ([a7f8b9a](https://github.com/loopingz/webda.io/commit/a7f8b9a875b2e3dc9e6bbc5d3f512862d38a22f0))
* **core:** dry run, parameters, configuration, mapper and operations behave the same in every path ([#1417](https://github.com/loopingz/webda.io/issues/1417)) ([570e567](https://github.com/loopingz/webda.io/commit/570e567b675a2aed2536b48ff0a7fce9330bd985))
* **models,core,content-mapper:** constructors, relations and toDTO without a cast, private attributes server-only ([#1433](https://github.com/loopingz/webda.io/issues/1433)) ([76aa1a8](https://github.com/loopingz/webda.io/commit/76aa1a89defac8e283f940bf0a3d951c04b5c1bb))
* **ql:** match LIKE in linear time and bound the work of a query ([#1346](https://github.com/loopingz/webda.io/issues/1346)) ([d0ce7d7](https://github.com/loopingz/webda.io/commit/d0ce7d7d7ead707d82f916d4f288c41bd91c2a95))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/utils bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>react-email: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/react-email-v4.0.0-rc.2...react-email-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **mailer:** build the precompiled templates again, name the props that hold HTML in `UnescapedProps`, and copy a remote stylesheet into the templates folder.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **core:** resolve the context client IP through the trusted proxies ([#1245](https://github.com/loopingz/webda.io/issues/1245)) ([8d5a306](https://github.com/loopingz/webda.io/commit/8d5a306dcb1072e35c91d5869aad712ff2208134))
* **mailer:** escape precompiled mail placeholders and inline only local stylesheets ([#1331](https://github.com/loopingz/webda.io/issues/1331)) ([a82dcd3](https://github.com/loopingz/webda.io/commit/a82dcd34a8ea9d97d639ad315aa1b505b5e40ef9))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/templates bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
</details>

<details><summary>runtime: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/runtime-v4.0.0-rc.2...runtime-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **core,postgres,runtime:** `/ready` stays at 200 with `degraded: true` while the connection is lost, a NUL character is a 400, and each process has its own identifier in the cluster.
* **oauth:** a custom login page must honour `prompt=login`, and the other redirect schemes go in `registrationRedirectPatterns`.
* **workflow:** the code that sends a signal by its key alone must name its target: update the senders first. Launching a flow asks for a signed-in user or application, unless the flow is `public`.
* **iam:** the instances must share their Registry, and the requests are refused after 5 minutes without the store of the policies.
* **runtime:** all the instances must share their keys and run this version: stop the ones of the earlier version first.
* **core,graphql,grpc,mcp:** a client with an access token must renew it and connect again. The authorizers are called again during a stream, with `renewal: true`, and a cleanup after the end of a session uses `runAsSystem`.
* **auth,core:** the earlier versions cannot check a scrypt hash: start with `hashing: { "algorithm": "bcrypt" }` to be able to go back. A login older than `reauthMaxAge` gets `REAUTHENTICATION_REQUIRED`, and `User.email` is read-only for the clients.
* **runtime:** the model must implement `canInvite()` and hide the pending invitations with `@serverOnly`. The pending invitations of version 3 must be sent again.
* **core:** stop every instance of the previous version before starting this one: it cannot read what this one writes. The `local` and `password` encrypters refuse their former format until `webda config encrypt --upgrade`.
* **core:** `Ident.normalizeEmail()` throws `INVALID_EMAIL` for anything else, and `Webda/Mailer` reads each string as one mailbox: give an array for several.
* **core:** a state-changing request whose `Origin` is not the API's own nor an allowed one is refused with 403 whatever the session, unless it only carries a Bearer token or a Hawk signature. `csrfOrigins` takes exact origins, not regular expressions.
* **runtime:** ProxyService answers 400 to a path with a `.` or `..` segment instead of resolving it.
* **core:** the API contracts of a model that declares the return type of its `toDTO()` or `toJSON()` follow it.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* the `_` attributes of the framework models (`_user`, `_avatar`...) leave their Input schema and the `__` ones (`__profile`, `__data`...) their Input and Output schemas. The generated contracts (OpenAPI, gRPC) change accordingly.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* [@server](https://github.com/server)Only attributes, and annotations for the _ and __ prefixes ([#1261](https://github.com/loopingz/webda.io/issues/1261)) ([2101538](https://github.com/loopingz/webda.io/commit/2101538b1dbd599efea00c9ff49d6f0b1a0aa287))
* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **auth,core:** an email address belongs to who proved it, and a login flood no longer locks its owner out ([#1353](https://github.com/loopingz/webda.io/issues/1353)) ([62287f0](https://github.com/loopingz/webda.io/commit/62287f0cb5e4a4afc2ca44e297ae1bb23d10b930))
* **core,graphql,grpc,mcp:** end the open connections with their session ([#1366](https://github.com/loopingz/webda.io/issues/1366)) ([c7aeff0](https://github.com/loopingz/webda.io/commit/c7aeff04572564e8375631aafa4a3e5e68a55ef9))
* **core,postgres,runtime:** recover each instance after a lost connection ([#1382](https://github.com/loopingz/webda.io/issues/1382)) ([dd0338d](https://github.com/loopingz/webda.io/commit/dd0338d6b3a513aa89a3214434f392f1e83a568b))
* **core:** accept an email only when it is exactly one address ([#1324](https://github.com/loopingz/webda.io/issues/1324)) ([30bdcec](https://github.com/loopingz/webda.io/commit/30bdcecbb5441f4050fb682c99256133f60c35e5))
* **core:** check the origin of every request that can use ambient credentials ([#1329](https://github.com/loopingz/webda.io/issues/1329)) ([a6b5ec2](https://github.com/loopingz/webda.io/commit/a6b5ec21b5ff1f36436ac00c736675813670431a))
* **core:** limit a client query to the attributes the model returns ([#1307](https://github.com/loopingz/webda.io/issues/1307)) ([17e6eb6](https://github.com/loopingz/webda.io/commit/17e6eb663ce47a9c6c0f97e75c290a40435deef3))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** separate the uses of the CryptoService keys and protect the stored ones ([#1345](https://github.com/loopingz/webda.io/issues/1345)) ([df8a2c1](https://github.com/loopingz/webda.io/commit/df8a2c1cfecf369ff3179fceda9ab01c0196d61f))
* **graphql:** read through the model operations, with a cross-transport parity test ([#1413](https://github.com/loopingz/webda.io/issues/1413)) ([fc71b1a](https://github.com/loopingz/webda.io/commit/fc71b1a8c04c91b3b55ff9f3c71e9ef37620760d))
* **iam:** apply a policy change on every instance within seconds ([#1371](https://github.com/loopingz/webda.io/issues/1371)) ([a6a6543](https://github.com/loopingz/webda.io/commit/a6a654347fe23ee698aefb622e0d2d2fbe17b79a))
* **mcp:** limit the calls and the unread answers of one caller ([#1377](https://github.com/loopingz/webda.io/issues/1377)) ([89c6cc3](https://github.com/loopingz/webda.io/commit/89c6cc33ae6a5cf4b6153a9aa977f68a89aad838))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **oauth:** honour the requests for a new login and check the unknown clients ([#1376](https://github.com/loopingz/webda.io/issues/1376)) ([45e9d36](https://github.com/loopingz/webda.io/commit/45e9d36f4be90221fd737bcd69a7dc976863f49d))
* **runtime:** give an invitation to who proved the address, and repair the runtime services ([#1351](https://github.com/loopingz/webda.io/issues/1351)) ([66dd511](https://github.com/loopingz/webda.io/commit/66dd5116770e4a471586371516405593b017fab5))
* **runtime:** keep proxied requests under the backend path and frame them safely ([#1317](https://github.com/loopingz/webda.io/issues/1317)) ([89aa275](https://github.com/loopingz/webda.io/commit/89aa27513c4f20bd31c1aaa63fe7cc0d526adac4))
* **runtime:** sign the messages between the instances of a cluster ([#1368](https://github.com/loopingz/webda.io/issues/1368)) ([621c4c3](https://github.com/loopingz/webda.io/commit/621c4c3da2dbf84f6f3ef40dff9f92e55072b725))
* **workflow:** keep the rights of the launcher and name the target of a signal ([#1372](https://github.com/loopingz/webda.io/issues/1372)) ([64b1dca](https://github.com/loopingz/webda.io/commit/64b1dcad0e7181ad4e5586b1e3668118e2a49927))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>sdk: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/sdk-v4.0.0-rc.2...sdk-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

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
</details>

<details><summary>sealed-client: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/sealed-client-v4.0.0-rc.2...sealed-client-v4.0.0-rc.3) (2027-01-02)


### Features

* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
</details>

<details><summary>serialize: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/serialize-v4.0.0-rc.2...serialize-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **serialize,core,kubernetes,workflow:** `KubeRunner` needs the right to create the Secrets and to delete the Jobs in their namespace.

### Features

* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))


### Bug Fixes

* **core:** read a request body in time proportional to its size ([#1310](https://github.com/loopingz/webda.io/issues/1310)) ([e5fedac](https://github.com/loopingz/webda.io/commit/e5fedac266df1fa5ec5eafc4abc41c5b0a3dab96))
* **serialize,core,kubernetes,workflow:** read messages and stored objects as data only ([#1356](https://github.com/loopingz/webda.io/issues/1356)) ([9addd13](https://github.com/loopingz/webda.io/commit/9addd138420ecceca207d83d433a95fdae830e21))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>sql: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/sql-v4.0.0-rc.2...sql-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **core,postgres,runtime:** `/ready` stays at 200 with `degraded: true` while the connection is lost, a NUL character is a 400, and each process has its own identifier in the cluster.
* **auth,hawk,ql:** `field != value` no longer returns the objects without the field: add `OR field IS NULL`. `User` has two more attributes, `getApiKey()` loses its cache parameter and `checkNonce()` returns a promise.
* **core,graphql,grpc,mcp:** a client with an access token must renew it and connect again. The authorizers are called again during a stream, with `renewal: true`, and a cleanup after the end of a session uses `runAsSystem`.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **stores:** a query without `LIMIT` returns 1,000 objects at most, an empty page is not always the last one, and a client query beyond the limits is a 400. The subclasses of `SQLRepository` and the SQL dialects have new signatures.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **ql:** `LIKE` matches the whole value everywhere: write `'%adm%'` for a part of it, in the permission queries too. `ComparisonExpression.likeToRegex()` is replaced by `WebdaQL.likeMatch()`.
* **core:** schedule `webda crypto reencrypt` once per rotation period, or set `retireWithoutReencryption`. A token or a session that lives longer than `keyLifespan` needs a higher value.
* **core:** the API contracts of a model that declares the return type of its `toDTO()` or `toJSON()` follow it.
* the `_` attributes of the framework models (`_user`, `_avatar`...) leave their Input schema and the `__` ones (`__profile`, `__data`...) their Input and Output schemas. The generated contracts (OpenAPI, gRPC) change accordingly.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))

### Features

* [@server](https://github.com/server)Only attributes, and annotations for the _ and __ prefixes ([#1261](https://github.com/loopingz/webda.io/issues/1261)) ([2101538](https://github.com/loopingz/webda.io/commit/2101538b1dbd599efea00c9ff49d6f0b1a0aa287))
* **core:** keep the ModelsMapped attributes with the Mapper service ([#1407](https://github.com/loopingz/webda.io/issues/1407)) ([98ecc7c](https://github.com/loopingz/webda.io/commit/98ecc7c0dce48ecf1caa736ecc0f4b5f5ddaf19b)), refs [#1257](https://github.com/loopingz/webda.io/issues/1257)
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **models:** [@created](https://github.com/created)At and [@updated](https://github.com/updated)At attributes set by the repository ([#1272](https://github.com/loopingz/webda.io/issues/1272)) ([ac10830](https://github.com/loopingz/webda.io/commit/ac108309cb50f6c65cd391101dc04668b02f2874)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* **sql:** add RelationalWebdaQL multi-hop LEFT JOIN, ORDER BY, and correlated EXISTS queries ([#1430](https://github.com/loopingz/webda.io/issues/1430)) ([3d37b53](https://github.com/loopingz/webda.io/commit/3d37b53f09d1efcda68a1bf81a083726bf0d2d82))


### Bug Fixes

* **auth,hawk,ql:** harden the second factor, the Hawk signatures and the comparisons of absent values ([#1333](https://github.com/loopingz/webda.io/issues/1333)) ([ce1fe48](https://github.com/loopingz/webda.io/commit/ce1fe48d89d3bb8b95b31f09097a1f790b4064dc))
* **core,graphql,grpc,mcp:** end the open connections with their session ([#1366](https://github.com/loopingz/webda.io/issues/1366)) ([c7aeff0](https://github.com/loopingz/webda.io/commit/c7aeff04572564e8375631aafa4a3e5e68a55ef9))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,postgres,runtime:** recover each instance after a lost connection ([#1382](https://github.com/loopingz/webda.io/issues/1382)) ([dd0338d](https://github.com/loopingz/webda.io/commit/dd0338d6b3a513aa89a3214434f392f1e83a568b))
* **core:** limit a client query to the attributes the model returns ([#1307](https://github.com/loopingz/webda.io/issues/1307)) ([17e6eb6](https://github.com/loopingz/webda.io/commit/17e6eb663ce47a9c6c0f97e75c290a40435deef3))
* **core:** rotate the CryptoService keys and end their lifespan ([#1325](https://github.com/loopingz/webda.io/issues/1325)) ([cfaba54](https://github.com/loopingz/webda.io/commit/cfaba5490ef3056866acf3be729a311ca528d2f5))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **ql:** match LIKE in linear time and bound the work of a query ([#1346](https://github.com/loopingz/webda.io/issues/1346)) ([d0ce7d7](https://github.com/loopingz/webda.io/commit/d0ce7d7d7ead707d82f916d4f288c41bd91c2a95))
* **security:** harden v4 defaults, cloud storage/KMS, archives, and transports ([#1424](https://github.com/loopingz/webda.io/issues/1424)) ([2e02b09](https://github.com/loopingz/webda.io/commit/2e02b093c55ece891dec575335c908073605aed4))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** bound the work of a client query, and never skip an object between pages ([#1354](https://github.com/loopingz/webda.io/issues/1354)) ([968cc39](https://github.com/loopingz/webda.io/commit/968cc39731fa4130bba02d4125b28fbf5ba66944))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/sql-schema bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>sql-schema: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/sql-schema-v4.0.0-rc.2...sql-schema-v4.0.0-rc.3) (2027-01-02)


### Bug Fixes

* **models,core:** let correct application code compile without a cast ([#1419](https://github.com/loopingz/webda.io/issues/1419)) ([d51cda5](https://github.com/loopingz/webda.io/commit/d51cda5f21c217bb5afae2ef3e9146e8e8830f99))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/models bumped to 4.0.0-rc.3
  * peerDependencies
    * @webda/models bumped to 4.0.0-rc.3
</details>

<details><summary>sqlite: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/sqlite-v4.0.0-rc.2...sqlite-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385))
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **serialize,core,kubernetes,workflow:** `KubeRunner` needs the right to create the Secrets and to delete the Jobs in their namespace.
* **auth,hawk,ql:** `field != value` no longer returns the objects without the field: add `OR field IS NULL`. `User` has two more attributes, `getApiKey()` loses its cache parameter and `checkNonce()` returns a promise.
* **core,graphql,grpc,mcp:** a client with an access token must renew it and connect again. The authorizers are called again during a stream, with `renewal: true`, and a cleanup after the end of a session uses `runAsSystem`.
* **core,models:** the key of a record of another model is not found, and a record whose class no longer exists fails with `UNKNOWN_STORED_TYPE`: declare the `@WebdaAlias` that the error names.
* **auth,core:** the earlier versions cannot check a scrypt hash: start with `hashing: { "algorithm": "bcrypt" }` to be able to go back. A login older than `reauthMaxAge` gets `REAUTHENTICATION_REQUIRED`, and `User.email` is read-only for the clients.
* **stores:** a query without `LIMIT` returns 1,000 objects at most, an empty page is not always the last one, and a client query beyond the limits is a 400. The subclasses of `SQLRepository` and the SQL dialects have new signatures.
* **core:** for the composite keys whose fields hold the separator or `%`, what stores the former string must be updated: `formerUIDs()` lists it. REST `GET` and `DELETE`, and the GraphQL reads, take each field of a composite key.
* **ql:** `LIKE` matches the whole value everywhere: write `'%adm%'` for a part of it, in the permission queries too. `ComparisonExpression.likeToRegex()` is replaced by `WebdaQL.likeMatch()`.
* **core:** schedule `webda crypto reencrypt` once per rotation period, or set `retireWithoutReencryption`. A token or a session that lives longer than `keyLifespan` needs a higher value.
* an unannotated __name attribute is sent to clients and an unannotated _name one is accepted from them: run `webdac code --module visibility`. stripPrivateFields(), getClientWritableAttributes() and the fourth argument of JSONUtils.stringify() are removed. ctx.write(model) sends its toDTO(). gRPC messages keep their _name attributes. A __name attribute is exposed as _name in GraphQL. InvitationService refuses an attribute a client can set.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** keep the ModelsMapped attributes with the Mapper service ([#1407](https://github.com/loopingz/webda.io/issues/1407)) ([98ecc7c](https://github.com/loopingz/webda.io/commit/98ecc7c0dce48ecf1caa736ecc0f4b5f5ddaf19b)), refs [#1257](https://github.com/loopingz/webda.io/issues/1257)
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **models:** [@created](https://github.com/created)At and [@updated](https://github.com/updated)At attributes set by the repository ([#1272](https://github.com/loopingz/webda.io/issues/1272)) ([ac10830](https://github.com/loopingz/webda.io/commit/ac108309cb50f6c65cd391101dc04668b02f2874)), refs [#1259](https://github.com/loopingz/webda.io/issues/1259)
* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* **sql:** add RelationalWebdaQL multi-hop LEFT JOIN, ORDER BY, and correlated EXISTS queries ([#1430](https://github.com/loopingz/webda.io/issues/1430)) ([3d37b53](https://github.com/loopingz/webda.io/commit/3d37b53f09d1efcda68a1bf81a083726bf0d2d82))
* the _ and __ prefixes of an attribute mean nothing at runtime ([#1262](https://github.com/loopingz/webda.io/issues/1262)) ([45d620f](https://github.com/loopingz/webda.io/commit/45d620f3078e51a2c74872af250adb64d1f1ef73))


### Bug Fixes

* **amqp,async:** safe reconnection, dead-letter queues and schedulers that launch once ([#1414](https://github.com/loopingz/webda.io/issues/1414)) ([01d5b5c](https://github.com/loopingz/webda.io/commit/01d5b5ca63261ec82f7703dc3c355aecc44940fb))
* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **auth,core:** an email address belongs to who proved it, and a login flood no longer locks its owner out ([#1353](https://github.com/loopingz/webda.io/issues/1353)) ([62287f0](https://github.com/loopingz/webda.io/commit/62287f0cb5e4a4afc2ca44e297ae1bb23d10b930))
* **auth,hawk,ql:** harden the second factor, the Hawk signatures and the comparisons of absent values ([#1333](https://github.com/loopingz/webda.io/issues/1333)) ([ce1fe48](https://github.com/loopingz/webda.io/commit/ce1fe48d89d3bb8b95b31f09097a1f790b4064dc))
* **aws,offline,models,kubernetes,valkey:** DynamoDB indexes that lose no item, a bounded change log, key page tokens ([#1439](https://github.com/loopingz/webda.io/issues/1439)) ([f60cf7a](https://github.com/loopingz/webda.io/commit/f60cf7a39dba421fa15b098780feebd2399b6716))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,graphql,grpc,mcp:** end the open connections with their session ([#1366](https://github.com/loopingz/webda.io/issues/1366)) ([c7aeff0](https://github.com/loopingz/webda.io/commit/c7aeff04572564e8375631aafa4a3e5e68a55ef9))
* **core,models:** confine each repository to the records of its model ([#1358](https://github.com/loopingz/webda.io/issues/1358)) ([6efc0f2](https://github.com/loopingz/webda.io/commit/6efc0f29bedb6c5a2b4d22bda96e66877a81585e))
* **core,workflow,gcp,amqp,async:** default services with a boot cache, one stop contract for consumers ([#1446](https://github.com/loopingz/webda.io/issues/1446)) ([5856b75](https://github.com/loopingz/webda.io/commit/5856b75cae68692b8a5fc591531a4a60b1d50866))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **core:** rotate the CryptoService keys and end their lifespan ([#1325](https://github.com/loopingz/webda.io/issues/1325)) ([cfaba54](https://github.com/loopingz/webda.io/commit/cfaba5490ef3056866acf3be729a311ca528d2f5))
* **core:** write composite primary keys in an unambiguous, reversible form ([#1352](https://github.com/loopingz/webda.io/issues/1352)) ([ec241b3](https://github.com/loopingz/webda.io/commit/ec241b3ee955b2344ffa2af6518589c1b12bfd48))
* **gcp,async,amqp,fs,core:** give failed messages back, relaunch stuck actions, check dead-letter queues ([#1434](https://github.com/loopingz/webda.io/issues/1434)) ([635bc66](https://github.com/loopingz/webda.io/commit/635bc661c2f28376e97bce0508e50cc4d6fc2e07))
* **models,azure,kubernetes,aws,offline:** writes without condition retry until stored, Cosmos ties by key, a budget for the replay lookup ([#1444](https://github.com/loopingz/webda.io/issues/1444)) ([abe5a67](https://github.com/loopingz/webda.io/commit/abe5a67d68abc41406e7a659897d05b07e461e8c))
* **models,core,auth:** keep the credentials and the rights that another request changed ([#1385](https://github.com/loopingz/webda.io/issues/1385)) ([1085aed](https://github.com/loopingz/webda.io/commit/1085aedc91dc3f59b05fc2a49f714d4eb1e794e7))
* **ql:** match LIKE in linear time and bound the work of a query ([#1346](https://github.com/loopingz/webda.io/issues/1346)) ([d0ce7d7](https://github.com/loopingz/webda.io/commit/d0ce7d7d7ead707d82f916d4f288c41bd91c2a95))
* **serialize,core,kubernetes,workflow:** read messages and stored objects as data only ([#1356](https://github.com/loopingz/webda.io/issues/1356)) ([9addd13](https://github.com/loopingz/webda.io/commit/9addd138420ecceca207d83d433a95fdae830e21))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** bound the work of a client query, and never skip an object between pages ([#1354](https://github.com/loopingz/webda.io/issues/1354)) ([968cc39](https://github.com/loopingz/webda.io/commit/968cc39731fa4130bba02d4125b28fbf5ba66944))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/sql bumped to 4.0.0-rc.3
    * @webda/sql-schema bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/bench bumped to 4.0.0-rc.3
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>templates: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/templates-v4.0.0-rc.2...templates-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **core,debug:** in YAML, the real secret replaces the encrypted text that the service used: the sessions end, and what was encrypted with the former text needs it. `webda package --config-only` needs `-o <file>` outside a terminal.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Bug Fixes

* **async:** close the operations whose access rules are not known ([b0dddb8](https://github.com/loopingz/webda.io/commit/b0dddb83a3e589f922504a5e55dcc86b34725f80))
* **core,debug:** mask the secrets, decrypt the YAML ones and debug on this machine only ([#1381](https://github.com/loopingz/webda.io/issues/1381)) ([c58ea93](https://github.com/loopingz/webda.io/commit/c58ea936eb4c034d8d883f7144534b5830e0029a))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
</details>

<details><summary>test: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/test-v4.0.0-rc.2...test-v4.0.0-rc.3) (2027-01-02)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/decorators bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.3
</details>

<details><summary>utils: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/utils-v4.0.0-rc.2...utils-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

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
</details>

<details><summary>valkey: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/valkey-v4.0.0-rc.2...valkey-v4.0.0-rc.3) (2027-01-02)


### Features

* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))
* **valkey:** store, queue and pub/sub on Valkey ([#1406](https://github.com/loopingz/webda.io/issues/1406)) ([1ae497f](https://github.com/loopingz/webda.io/commit/1ae497fcf75cc0a38386cff53c69c7157b5e85fe))


### Bug Fixes

* **amqp,async:** safe reconnection, dead-letter queues and schedulers that launch once ([#1414](https://github.com/loopingz/webda.io/issues/1414)) ([01d5b5c](https://github.com/loopingz/webda.io/commit/01d5b5ca63261ec82f7703dc3c355aecc44940fb))
* **aws,offline,models,kubernetes,valkey:** DynamoDB indexes that lose no item, a bounded change log, key page tokens ([#1439](https://github.com/loopingz/webda.io/issues/1439)) ([f60cf7a](https://github.com/loopingz/webda.io/commit/f60cf7a39dba421fa15b098780feebd2399b6716))
* **core,workflow,gcp,amqp,async:** default services with a boot cache, one stop contract for consumers ([#1446](https://github.com/loopingz/webda.io/issues/1446)) ([5856b75](https://github.com/loopingz/webda.io/commit/5856b75cae68692b8a5fc591531a4a60b1d50866))
* **gcp,async,amqp,fs,core:** give failed messages back, relaunch stuck actions, check dead-letter queues ([#1434](https://github.com/loopingz/webda.io/issues/1434)) ([635bc66](https://github.com/loopingz/webda.io/commit/635bc661c2f28376e97bce0508e50cc4d6fc2e07))
* **stores:** atomic upserts, one set of errors, Cosmos queries and the offline cursor ([#1422](https://github.com/loopingz/webda.io/issues/1422)) ([7858f86](https://github.com/loopingz/webda.io/commit/7858f86b95a3761671f0fa22f706c8b5f0a45c73))
* **stores:** one contract for filters, order, paging, increments and empty values ([#1416](https://github.com/loopingz/webda.io/issues/1416)) ([4a84cbf](https://github.com/loopingz/webda.io/commit/4a84cbf87f3ac481c622d6b019a14839ea4a55dc))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>versioning: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/versioning-v4.0.0-rc.2...versioning-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **models:** the JSON form and the copies of these objects no longer hold these attributes, and the password of the Authentication.PasswordCreate and PasswordUpdate events is a fingerprint of the hash.
* **versioning,offline:** patch() refuses a delta that diff() cannot have produced, and documents over the size and depth limits are refused.

### Features

* **models:** keep critical attributes out of what travels with an object ([#1390](https://github.com/loopingz/webda.io/issues/1390)) ([37c1d75](https://github.com/loopingz/webda.io/commit/37c1d750b3484197baa58fdc12721ab14cb76ad2))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Bug Fixes

* **versioning,offline:** check a delta against its document and bound its cost ([#1340](https://github.com/loopingz/webda.io/issues/1340)) ([2ff3942](https://github.com/loopingz/webda.io/commit/2ff39422eaf6d5b5d8b566d0b3934dd063e32fd7))
* **versioning:** do not confuse document keys with Object.prototype members ([#1264](https://github.com/loopingz/webda.io/issues/1264)) ([53141a3](https://github.com/loopingz/webda.io/commit/53141a3d97190e770c0110ac31269a2c8259b44a))
* **versioning:** reverse() gives back the texts inside a replaced array item ([#1350](https://github.com/loopingz/webda.io/issues/1350)) ([ca7558e](https://github.com/loopingz/webda.io/commit/ca7558ecd5a782c08f21c38d2372d08f05716be7))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
  * peerDependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/models bumped to 4.0.0-rc.3
</details>

<details><summary>workflow: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/workflow-v4.0.0-rc.2...workflow-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **core:** keys set to undefined were ignored, they have to be left out.
* **core:** await the listeners of the operation events and complete the audit entry ([#1394](https://github.com/loopingz/webda.io/issues/1394))
* **core:** declare the defaults of the service parameters with @default only ([#1392](https://github.com/loopingz/webda.io/issues/1392))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389))
* **core:** AsyncAction.checkAct() is named requireAct(): the framework itself calls it, and checkAct() is the name of a hook of Webda 3.
* **core,postgres,runtime:** `/ready` stays at 200 with `degraded: true` while the connection is lost, a NUL character is a 400, and each process has its own identifier in the cluster.
* **oauth:** a custom login page must honour `prompt=login`, and the other redirect schemes go in `registrationRedirectPatterns`.
* **auth:** the pages that link an account through the login url add `link=1`, and a certificate needs an existing user.
* **workflow:** the code that sends a signal by its key alone must name its target: update the senders first. Launching a flow asks for a signed-in user or application, unless the flow is `public`.
* **core,compiler:** a subclass of a filter now refuses requests, and an entry of `services` that cannot be loaded stops the start. Use `healthPath` for the readiness probe only.
* **serialize,core,kubernetes,workflow:** `KubeRunner` needs the right to create the Secrets and to delete the Jobs in their namespace.
* **auth,core:** the earlier versions cannot check a scrypt hash: start with `hashing: { "algorithm": "bcrypt" }` to be able to go back. A login older than `reauthMaxAge` gets `REAUTHENTICATION_REQUIRED`, and `User.email` is read-only for the clients.
* **stores:** a query without `LIMIT` returns 1,000 objects at most, an empty page is not always the last one, and a client query beyond the limits is a 400. The subclasses of `SQLRepository` and the SQL dialects have new signatures.
* **core:** the API contracts of a model that declares the return type of its `toDTO()` or `toJSON()` follow it.
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** await the listeners of the operation events and complete the audit entry ([#1394](https://github.com/loopingz/webda.io/issues/1394)) ([464dc9e](https://github.com/loopingz/webda.io/commit/464dc9e959b590229f53211da724d68a0c3689f4))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))
* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
* **models:** read models read-only and save only what changed on an editable one ([#1391](https://github.com/loopingz/webda.io/issues/1391)) ([5df417c](https://github.com/loopingz/webda.io/commit/5df417c58593140cb31fe37558d0426c60dc7b83))
* **models:** read several keys with one request and group the reads of the links ([#1389](https://github.com/loopingz/webda.io/issues/1389)) ([025c7d2](https://github.com/loopingz/webda.io/commit/025c7d2b54bdb95b2b27b842603264399f1c8a8e))
* SafeRegExp migration, complete deps:graph coverage, and ESLint warning burn-down ([#1453](https://github.com/loopingz/webda.io/issues/1453)) ([d1862a1](https://github.com/loopingz/webda.io/commit/d1862a1ab40cbc48e8991207ffffef8a57b6ab8c))


### Bug Fixes

* **auth,core:** an email address belongs to who proved it, and a login flood no longer locks its owner out ([#1353](https://github.com/loopingz/webda.io/issues/1353)) ([62287f0](https://github.com/loopingz/webda.io/commit/62287f0cb5e4a4afc2ca44e297ae1bb23d10b930))
* **auth:** link an account only on request and refuse the deleted users ([#1373](https://github.com/loopingz/webda.io/issues/1373)) ([521d15f](https://github.com/loopingz/webda.io/commit/521d15f4e1210e76998b6c7de46d4cb07038fe20))
* **compiler:** export the access rules of the operations ([b5ce394](https://github.com/loopingz/webda.io/commit/b5ce394446f4a0cced1c62ebb2980aeb4e6f03ca))
* **core,compiler:** do not serve requests without a configured protection ([#1365](https://github.com/loopingz/webda.io/issues/1365)) ([2d0eed6](https://github.com/loopingz/webda.io/commit/2d0eed62aaa0b2144580da7f8521cfc0387851d6))
* **core,postgres,runtime:** recover each instance after a lost connection ([#1382](https://github.com/loopingz/webda.io/issues/1382)) ([dd0338d](https://github.com/loopingz/webda.io/commit/dd0338d6b3a513aa89a3214434f392f1e83a568b))
* **core,workflow,gcp,amqp,async:** default services with a boot cache, one stop contract for consumers ([#1446](https://github.com/loopingz/webda.io/issues/1446)) ([5856b75](https://github.com/loopingz/webda.io/commit/5856b75cae68692b8a5fc591531a4a60b1d50866))
* **core,workflow,graphql:** apply a rolled-back configuration, wait for the stop time a service declares, refuse actions without input schema ([#1440](https://github.com/loopingz/webda.io/issues/1440)) ([5819cc7](https://github.com/loopingz/webda.io/commit/5819cc7df53835985fd0afc353c96008e75d73ec))
* **core:** apply the access options of a model action ([#1295](https://github.com/loopingz/webda.io/issues/1295)) ([f2bfee6](https://github.com/loopingz/webda.io/commit/f2bfee6c7e609e903514f5d950f4803b4698e86d))
* **core:** dry run, parameters, configuration, mapper and operations behave the same in every path ([#1417](https://github.com/loopingz/webda.io/issues/1417)) ([570e567](https://github.com/loopingz/webda.io/commit/570e567b675a2aed2536b48ff0a7fce9330bd985))
* **core:** limit a client query to the attributes the model returns ([#1307](https://github.com/loopingz/webda.io/issues/1307)) ([17e6eb6](https://github.com/loopingz/webda.io/commit/17e6eb663ce47a9c6c0f97e75c290a40435deef3))
* **core:** refuse to register an operation with a permissionQuery ([0654b0c](https://github.com/loopingz/webda.io/commit/0654b0c26dd7be1b6be4c88723a3138f1b1b53fb))
* **core:** report the Webda 3 settings and follow a configuration change only through parameters.with() ([#1386](https://github.com/loopingz/webda.io/issues/1386)) ([ac53213](https://github.com/loopingz/webda.io/commit/ac532133a6a3d5cd85d4929b4c78d8f87b885df9))
* **oauth:** honour the requests for a new login and check the unknown clients ([#1376](https://github.com/loopingz/webda.io/issues/1376)) ([45e9d36](https://github.com/loopingz/webda.io/commit/45e9d36f4be90221fd737bcd69a7dc976863f49d))
* **serialize,core,kubernetes,workflow:** read messages and stored objects as data only ([#1356](https://github.com/loopingz/webda.io/issues/1356)) ([9addd13](https://github.com/loopingz/webda.io/commit/9addd138420ecceca207d83d433a95fdae830e21))
* **stores:** bound the work of a client query, and never skip an object between pages ([#1354](https://github.com/loopingz/webda.io/issues/1354)) ([968cc39](https://github.com/loopingz/webda.io/commit/968cc39731fa4130bba02d4125b28fbf5ba66944))
* **workflow:** keep the rights of the launcher and name the target of a signal ([#1372](https://github.com/loopingz/webda.io/issues/1372)) ([64b1dca](https://github.com/loopingz/webda.io/commit/64b1dcad0e7181ad4e5586b1e3668118e2a49927))


### Code Refactoring

* **core:** declare the defaults of the service parameters with [@default](https://github.com/default) only ([#1392](https://github.com/loopingz/webda.io/issues/1392)) ([b3c97f6](https://github.com/loopingz/webda.io/commit/b3c97f69d6c4e5810787be05f0cbbb0ba3e2d028))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.3
    * @webda/content-mapper bumped to 4.0.0-rc.3
    * @webda/ql bumped to 4.0.0-rc.3
    * @webda/test bumped to 4.0.0-rc.3
</details>

<details><summary>workout: 4.0.0-rc.3</summary>

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/workout-v4.0.0-rc.2...workout-v4.0.0-rc.3) (2027-01-02)


###   BREAKING CHANGES

* **workout,core:** a value of the logs may be a marker, the next lines of a message start with ` |`, and the log files have the mode `0600`: set `mode` when another account reads them.

### Features

* **dx:** enforce strict TypeScript across all packages, eliminate [@ts-ignore](https://github.com/ts-ignore), and add source-level Vitest DX ([#1427](https://github.com/loopingz/webda.io/issues/1427)) ([8dc0617](https://github.com/loopingz/webda.io/commit/8dc0617c344e20f850ff8b69e63896e3ee327f10))
* **workout,core:** remove credentials and personal data from the logs ([#1338](https://github.com/loopingz/webda.io/issues/1338)) ([6c7f53b](https://github.com/loopingz/webda.io/commit/6c7f53b0030dd73aaa493db8562fbcf1067c6ad4))


### Bug Fixes

* **compiler:** print every compile error before the build exits ([#1299](https://github.com/loopingz/webda.io/issues/1299)) ([d848bc6](https://github.com/loopingz/webda.io/commit/d848bc6c016ee733384f0223c105a692045b2494))
</details>

---
This PR was generated with [Release Please](https://github.com/googleapis/release-please). See [documentation](https://github.com/googleapis/release-please#release-please).
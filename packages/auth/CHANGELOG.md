# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/auth-v4.0.0-rc.2...auth-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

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

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/auth-v4.0.0-rc.1...auth-v4.0.0-rc.2) (2026-12-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/models bumped to 4.0.0-rc.2
    * @webda/utils bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/content-mapper bumped to 4.0.0-rc.2
    * @webda/fs bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/auth-v4.0.0-beta.14...auth-v4.0.0-rc.1) (2026-11-14)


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
    * @webda/content-mapper bumped to 4.0.0-rc.1
    * @webda/fs bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/auth-v4.0.0-beta.13...auth-v4.0.0-beta.14) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.14
    * @webda/models bumped to 4.0.0-beta.14
    * @webda/utils bumped to 4.0.0-beta.13
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.14
    * @webda/fs bumped to 4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/auth-v4.0.0-beta.12...auth-v4.0.0-beta.13) (2026-11-04)


### ⚠ BREAKING CHANGES

* **core:** complete action REST bindings and OpenAPI ([#996](https://github.com/loopingz/webda.io/issues/996))

### Features

* **auth:** store the password escrow with the password change ([#1018](https://github.com/loopingz/webda.io/issues/1018)) ([712e1ef](https://github.com/loopingz/webda.io/commit/712e1ef5abe616b50062c37529fa7613428ce4c1))
* **core:** complete action REST bindings and OpenAPI ([#996](https://github.com/loopingz/webda.io/issues/996)) ([d9ddb34](https://github.com/loopingz/webda.io/commit/d9ddb34f2ec01bece5c4ca64631e14fe6d3d6264))
* **core:** refuse to start when a [@webda](https://github.com/webda) package is loaded twice ([#965](https://github.com/loopingz/webda.io/issues/965)) ([b67f2d4](https://github.com/loopingz/webda.io/commit/b67f2d43192591f25e6c99a6fe575e64d3a519d2))
* **sealed:** offline decrypt-on-read, sealed-field query warning, escrow kid precondition, set size cap ([#1022](https://github.com/loopingz/webda.io/issues/1022)) ([5be9b53](https://github.com/loopingz/webda.io/commit/5be9b53aafacda210eda0163158273444d5c471a))


### Bug Fixes

* **auth:** support canonical baseUrl for emailed links and throttle changePassword ([#1036](https://github.com/loopingz/webda.io/issues/1036)) ([217eea7](https://github.com/loopingz/webda.io/commit/217eea7d513df2b08505ce3b9205ae53e9da0223))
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
    * @webda/content-mapper bumped to 4.0.0-beta.11
    * @webda/fs bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/auth-v4.0.0-beta.11...auth-v4.0.0-beta.12) (2026-10-22)


### ⚠ BREAKING CHANGES

* Webda/Mailer moved to @webda/mailer

### Features

* @webda/templates and @webda/mailer, keep only mailer contracts in core ([#58](https://github.com/loopingz/webda.io/issues/58)) ([#984](https://github.com/loopingz/webda.io/issues/984)) ([58e6ee6](https://github.com/loopingz/webda.io/commit/58e6ee6cddf42f58776d18a4c94fc2528846d6e2))
* **auth:** add an SMS second factor with a pluggable SmsSender ([#979](https://github.com/loopingz/webda.io/issues/979)) ([05a9bf2](https://github.com/loopingz/webda.io/commit/05a9bf2b825add2a24ff3164cf17bba274912de1)), closes [#61](https://github.com/loopingz/webda.io/issues/61)
* **auth:** track MFA verification time and enforce step-up freshness (maxMfaAge) ([#963](https://github.com/loopingz/webda.io/issues/963)) ([86cda56](https://github.com/loopingz/webda.io/commit/86cda56d06e3812c3e80a34d2b93488b2254a934))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.12
    * @webda/models bumped to 4.0.0-beta.12
    * @webda/utils bumped to 4.0.0-beta.11
    * @webda/workout bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.12
    * @webda/content-mapper bumped to 4.0.0-beta.10
    * @webda/fs bumped to 4.0.0-beta.12
    * @webda/test bumped to 4.0.0-beta.8

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/auth-v4.0.0-beta.10...auth-v4.0.0-beta.11) (2026-10-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.11
    * @webda/models bumped to 4.0.0-beta.11
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.11
    * @webda/fs bumped to 4.0.0-beta.11

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/auth-v4.0.0-beta.9...auth-v4.0.0-beta.10) (2026-10-15)


### Features

* **auth:** add model-scoped MFA with typed behavior configuration ([#888](https://github.com/loopingz/webda.io/issues/888)) ([ee068e8](https://github.com/loopingz/webda.io/commit/ee068e879ba3b49ccfcd103c3cbb9b72a9a9a9e5))
* **auth:** TLS client certificate (mTLS) authentication ([#834](https://github.com/loopingz/webda.io/issues/834)) ([#899](https://github.com/loopingz/webda.io/issues/899)) ([5bf7996](https://github.com/loopingz/webda.io/commit/5bf7996fb9ac76506f8d1f2311f7e4453159e54e))
* delegated OAuth 2.1 tokens with operation-level consent ([#928](https://github.com/loopingz/webda.io/issues/928)) ([44709d6](https://github.com/loopingz/webda.io/commit/44709d6adea6a7e346ada3bb7bd309ef3d9a54e0))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.10
    * @webda/models bumped to 4.0.0-beta.10
    * @webda/utils bumped to 4.0.0-beta.10
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.10
    * @webda/content-mapper bumped to 4.0.0-beta.9
    * @webda/fs bumped to 4.0.0-beta.10

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/auth-v4.0.0-beta.8...auth-v4.0.0-beta.9) (2026-10-14)


### Features

* **postgres:** read and migrate Webda 3 data in place ([#889](https://github.com/loopingz/webda.io/issues/889)) ([#895](https://github.com/loopingz/webda.io/issues/895)) ([2186dc7](https://github.com/loopingz/webda.io/commit/2186dc7f77141e2c1fae72e26d0c08a163f2bca7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.9
    * @webda/models bumped to 4.0.0-beta.9
    * @webda/utils bumped to 4.0.0-beta.9
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.9
    * @webda/content-mapper bumped to 4.0.0-beta.8
    * @webda/fs bumped to 4.0.0-beta.9

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/auth-v4.0.0-beta.7...auth-v4.0.0-beta.8) (2026-10-12)


### Bug Fixes

* enable strict mode in ql, oci, fs and auth ([#874](https://github.com/loopingz/webda.io/issues/874)) ([dec29f6](https://github.com/loopingz/webda.io/commit/dec29f657429eea40a21f0cae901af1e2c46074d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.8
    * @webda/models bumped to 4.0.0-beta.8
    * @webda/utils bumped to 4.0.0-beta.8
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.8
    * @webda/fs bumped to 4.0.0-beta.8
    * @webda/test bumped to 4.0.0-beta.7

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/auth-v4.0.0-beta.6...auth-v4.0.0-beta.7) (2026-10-11)


### Features

* stable and documented configuration secret encryption ([#837](https://github.com/loopingz/webda.io/issues/837)) ([55fad94](https://github.com/loopingz/webda.io/commit/55fad94e96537c0b44ade1cdfb88e4b5e6c6035b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.7
    * @webda/models bumped to 4.0.0-beta.7
    * @webda/utils bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.7
    * @webda/content-mapper bumped to 4.0.0-beta.7
    * @webda/fs bumped to 4.0.0-beta.7

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/auth-v4.0.0-beta.5...auth-v4.0.0-beta.6) (2026-10-09)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.6
    * @webda/models bumped to 4.0.0-beta.6
    * @webda/utils bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.6
    * @webda/content-mapper bumped to 4.0.0-beta.6
    * @webda/fs bumped to 4.0.0-beta.6
    * @webda/test bumped to 4.0.0-beta.6

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/auth-v4.0.0-beta.4...auth-v4.0.0-beta.5) (2026-10-08)


### ⚠ BREAKING CHANGES

* **core:** models defining canAct are now enforced on REST, gRPC and MCP operations; refused calls return 403. Query pages can be shorter than their LIMIT. OwnerModel ignores a client supplied _user. ResourceAcl.canAct signature changed to (context, action) and entries need a principal.

### Bug Fixes

* **auth:** give the stub provider test helper a declarable type ([4ee513c](https://github.com/loopingz/webda.io/commit/4ee513c3ef09c1522bb5bd12f716cedf8880891f))
* **core:** enforce model permissions on every transport, deny by default ([#810](https://github.com/loopingz/webda.io/issues/810)) ([24c1182](https://github.com/loopingz/webda.io/commit/24c11824f38999ef28ec7795c8af8d0ba862d9be))
* **packaging:** point every package's repository at its monorepo folder ([#812](https://github.com/loopingz/webda.io/issues/812)) ([3717b73](https://github.com/loopingz/webda.io/commit/3717b73c7a7b91348057d84c8e64ecf840c75cb1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.5
    * @webda/models bumped to 4.0.0-beta.5
    * @webda/utils bumped to 4.0.0-beta.5
    * @webda/workout bumped to 4.0.0-beta.5
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.5
    * @webda/content-mapper bumped to 4.0.0-beta.5
    * @webda/fs bumped to 4.0.0-beta.5
    * @webda/test bumped to 4.0.0-beta.5

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/auth-v4.0.0-beta.3...auth-v4.0.0-beta.4) (2026-10-08)


### ⚠ BREAKING CHANGES

* **google-auth:** configure the provider as its own service next to Authentication (redirects.success/failure, authorized_uris); the referer whitelist, no_referer, exposeScope, project_id, the GoogleAuth.Tokens event and getLocalClient are removed.
* **auth:** redesign authentication with @webda/auth ([#800](https://github.com/loopingz/webda.io/issues/800))

### Features

* **auth:** redesign authentication with @webda/auth ([#800](https://github.com/loopingz/webda.io/issues/800)) ([74dc5df](https://github.com/loopingz/webda.io/commit/74dc5df103bdf93cdab92b02ef966598e44e2735))
* **google-auth:** port Google login onto @webda/auth with hardened OAuth flow ([#804](https://github.com/loopingz/webda.io/issues/804)) ([e4c4b57](https://github.com/loopingz/webda.io/commit/e4c4b570e4db6018b9891480fcac3e718e01f144))


### Bug Fixes

* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.4
    * @webda/models bumped to 4.0.0-beta.4
    * @webda/utils bumped to 4.0.0-beta.4
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.4
    * @webda/content-mapper bumped to 4.0.0-beta.4
    * @webda/fs bumped to 4.0.0-beta.4

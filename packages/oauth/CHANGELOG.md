# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/oauth-v4.0.0-rc.2...oauth-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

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

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/oauth-v4.0.0-rc.1...oauth-v4.0.0-rc.2) (2026-12-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/models bumped to 4.0.0-rc.2
    * @webda/utils bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/auth bumped to 4.0.0-rc.2
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/content-mapper bumped to 4.0.0-rc.2
    * @webda/fs bumped to 4.0.0-rc.2
    * @webda/mcp bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/oauth-v4.0.0-beta.14...oauth-v4.0.0-rc.1) (2026-11-14)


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
    * @webda/auth bumped to 4.0.0-rc.1
    * @webda/compiler bumped to 4.0.0-rc.1
    * @webda/content-mapper bumped to 4.0.0-rc.1
    * @webda/fs bumped to 4.0.0-rc.1
    * @webda/mcp bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/oauth-v4.0.0-beta.13...oauth-v4.0.0-beta.14) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.14
    * @webda/models bumped to 4.0.0-beta.14
    * @webda/utils bumped to 4.0.0-beta.13
  * devDependencies
    * @webda/auth bumped to 4.0.0-beta.14
    * @webda/compiler bumped to 4.0.0-beta.14
    * @webda/fs bumped to 4.0.0-beta.14
    * @webda/mcp bumped to 4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/oauth-v4.0.0-beta.12...oauth-v4.0.0-beta.13) (2026-11-04)


### Features

* **azure:** add Azure services, Container Apps and Functions deployers ([#998](https://github.com/loopingz/webda.io/issues/998)) ([6c7b1aa](https://github.com/loopingz/webda.io/commit/6c7b1aa386b8930c125ce5c975e74ec0c21e686b))
* **core:** refuse to start when a [@webda](https://github.com/webda) package is loaded twice ([#965](https://github.com/loopingz/webda.io/issues/965)) ([b67f2d4](https://github.com/loopingz/webda.io/commit/b67f2d43192591f25e6c99a6fe575e64d3a519d2))
* **oauth,oidc:** shared login across applications with remote resource-bound access tokens ([#993](https://github.com/loopingz/webda.io/issues/993)) ([2c9778a](https://github.com/loopingz/webda.io/commit/2c9778ac61ec09cddd54fcbeb104d3b7c8829e63)), closes [#992](https://github.com/loopingz/webda.io/issues/992)
* **oauth:** let one refresh-token family mint tokens for several resources ([#1056](https://github.com/loopingz/webda.io/issues/1056)) ([9b0832b](https://github.com/loopingz/webda.io/commit/9b0832b825663add30e8975966b7319d8922afa9)), closes [#1049](https://github.com/loopingz/webda.io/issues/1049)


### Bug Fixes

* **core:** keep the session when refreshes race with the same token ([#1053](https://github.com/loopingz/webda.io/issues/1053)) ([6fdb416](https://github.com/loopingz/webda.io/commit/6fdb4168e383b079b8a47d09a2bf46e61534a596)), closes [#1052](https://github.com/loopingz/webda.io/issues/1052)
* **oauth:** block MFA-pending sessions at authorize and preserve mfaAt across refresh ([#1033](https://github.com/loopingz/webda.io/issues/1033)) ([b385f56](https://github.com/loopingz/webda.io/commit/b385f5641cc551e7fe99182730ca85c86e0b73b1))
* **security:** address medium and low security review findings (AGY-018 to AGY-036) ([#1050](https://github.com/loopingz/webda.io/issues/1050)) ([8de0715](https://github.com/loopingz/webda.io/commit/8de0715354ba3dd7f6afbca406eb8269ab6d748c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/models bumped to 4.0.0-beta.13
    * @webda/utils bumped to 4.0.0-beta.12
    * @webda/workout bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/auth bumped to 4.0.0-beta.13
    * @webda/compiler bumped to 4.0.0-beta.13
    * @webda/content-mapper bumped to 4.0.0-beta.11
    * @webda/fs bumped to 4.0.0-beta.13
    * @webda/mcp bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/oauth-v4.0.0-beta.11...oauth-v4.0.0-beta.12) (2026-10-22)


### Features

* end-to-end encrypted model fields (SealedField, UserKeys, @webda/sealed-client) ([#941](https://github.com/loopingz/webda.io/issues/941)) ([fbc5bd2](https://github.com/loopingz/webda.io/commit/fbc5bd24b1f60c87c53c33f9d1650634834c894e))
* **mcp,oauth:** dynamic client registration, resource-bound tokens and insufficient_scope ([#901](https://github.com/loopingz/webda.io/issues/901)) ([#988](https://github.com/loopingz/webda.io/issues/988)) ([f75c854](https://github.com/loopingz/webda.io/commit/f75c8548791ef77a81bca304e4f5e5f84094b807))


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
    * @webda/auth bumped to 4.0.0-beta.12
    * @webda/compiler bumped to 4.0.0-beta.12
    * @webda/content-mapper bumped to 4.0.0-beta.10
    * @webda/fs bumped to 4.0.0-beta.12
    * @webda/mcp bumped to 4.0.0-beta.12
    * @webda/test bumped to 4.0.0-beta.8

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/oauth-v4.0.0-beta.10...oauth-v4.0.0-beta.11) (2026-10-16)


### Bug Fixes

* **oauth:** copy configured clients without structuredClone ([#929](https://github.com/loopingz/webda.io/issues/929)) ([e2e3301](https://github.com/loopingz/webda.io/commit/e2e330104117554981a966cd94e0d5a0e3dccb58))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.11
    * @webda/models bumped to 4.0.0-beta.11
  * devDependencies
    * @webda/auth bumped to 4.0.0-beta.11
    * @webda/compiler bumped to 4.0.0-beta.11
    * @webda/fs bumped to 4.0.0-beta.11

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/oauth-v4.0.0-beta.9...oauth-v4.0.0-beta.10) (2026-10-15)


### Features

* delegated OAuth 2.1 tokens with operation-level consent ([#928](https://github.com/loopingz/webda.io/issues/928)) ([44709d6](https://github.com/loopingz/webda.io/commit/44709d6adea6a7e346ada3bb7bd309ef3d9a54e0))


### Bug Fixes

* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.10
    * @webda/models bumped to 4.0.0-beta.10
    * @webda/utils bumped to 4.0.0-beta.10
  * devDependencies
    * @webda/auth bumped to 4.0.0-beta.10
    * @webda/compiler bumped to 4.0.0-beta.10
    * @webda/content-mapper bumped to 4.0.0-beta.9
    * @webda/fs bumped to 4.0.0-beta.10

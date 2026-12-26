# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/oauth-v4.0.0-rc.2...oauth-v4.0.0-rc.3) (2026-12-26)


### ⚠ BREAKING CHANGES

* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252))
* **core:** parameters documented with a literal @default now get that value when not configured, where they could be undefined before. loadParameters() is removed from the services that defined it, and loadParametersGenerator is no longer exported by @webda/content-mapper.

### Features

* **core:** apply literal [@default](https://github.com/default) values to service parameters ([#1249](https://github.com/loopingz/webda.io/issues/1249)) ([f174882](https://github.com/loopingz/webda.io/commit/f174882930e96cb552282dbea7baa0578a53723a))
* **core:** use Schema defaults directly and resolve x-webda-default templates ([#1252](https://github.com/loopingz/webda.io/issues/1252)) ([24965a3](https://github.com/loopingz/webda.io/commit/24965a38262999c724330e8fe5a90747340c13fc))


### Bug Fixes

* **compiler:** export the access rules of the operations ([b5ce394](https://github.com/loopingz/webda.io/commit/b5ce394446f4a0cced1c62ebb2980aeb4e6f03ca))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.3
    * @webda/models bumped to 4.0.0-rc.3
    * @webda/utils bumped to 4.0.0-rc.3
    * @webda/workout bumped to 4.0.0-rc.3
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

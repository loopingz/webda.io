# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/versioning-v4.0.0-rc.2...versioning-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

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

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/versioning-v4.0.0-rc.1...versioning-v4.0.0-rc.2) (2026-12-12)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/models bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2
  * peerDependencies
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/models bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/versioning-v4.0.0-beta.14...versioning-v4.0.0-rc.1) (2026-11-14)


### Features

* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/core bumped to 4.0.0-rc.1
    * @webda/models bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1
  * peerDependencies
    * @webda/core bumped to 4.0.0-rc.1
    * @webda/models bumped to 4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/versioning-v4.0.0-beta.13...versioning-v4.0.0-beta.14) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.14
    * @webda/models bumped to 4.0.0-beta.14
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.14
    * @webda/models bumped to 4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/versioning-v4.0.0-beta.12...versioning-v4.0.0-beta.13) (2026-11-04)


### Bug Fixes

* remediate CodeQL security and quality alerts ([#995](https://github.com/loopingz/webda.io/issues/995)) ([3ce3fb3](https://github.com/loopingz/webda.io/commit/3ce3fb31f879f0508b2cb83b34bd554c47b294e4))
* **security:** address medium and low security review findings (AGY-018 to AGY-036) ([#1050](https://github.com/loopingz/webda.io/issues/1050)) ([8de0715](https://github.com/loopingz/webda.io/commit/8de0715354ba3dd7f6afbca406eb8269ab6d748c))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/models bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/models bumped to 4.0.0-beta.13

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/versioning-v4.0.0-beta.11...versioning-v4.0.0-beta.12) (2026-10-22)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.12
    * @webda/models bumped to 4.0.0-beta.12
    * @webda/test bumped to 4.0.0-beta.8
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.12
    * @webda/models bumped to 4.0.0-beta.12

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/versioning-v4.0.0-beta.10...versioning-v4.0.0-beta.11) (2026-10-16)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.11
    * @webda/models bumped to 4.0.0-beta.11
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.11
    * @webda/models bumped to 4.0.0-beta.11

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/versioning-v4.0.0-beta.9...versioning-v4.0.0-beta.10) (2026-10-15)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.10
    * @webda/models bumped to 4.0.0-beta.10
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.10
    * @webda/models bumped to 4.0.0-beta.10

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/versioning-v4.0.0-beta.8...versioning-v4.0.0-beta.9) (2026-10-14)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.9
    * @webda/models bumped to 4.0.0-beta.9
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.9
    * @webda/models bumped to 4.0.0-beta.9

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/versioning-v4.0.0-beta.7...versioning-v4.0.0-beta.8) (2026-10-12)


### Bug Fixes

* enable strict mode in ten small packages ([#872](https://github.com/loopingz/webda.io/issues/872)) ([ecad571](https://github.com/loopingz/webda.io/commit/ecad571d67963ea4c35b47ddfafc1b91c2d7b12f))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.8
    * @webda/models bumped to 4.0.0-beta.8
    * @webda/test bumped to 4.0.0-beta.7
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.8
    * @webda/models bumped to 4.0.0-beta.8

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/versioning-v4.0.0-beta.6...versioning-v4.0.0-beta.7) (2026-10-11)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.7
    * @webda/models bumped to 4.0.0-beta.7
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.7
    * @webda/models bumped to 4.0.0-beta.7

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/versioning-v4.0.0-beta.5...versioning-v4.0.0-beta.6) (2026-10-09)


### Bug Fixes

* **deps:** upgrade nodemailer, deepmerge-ts, jsondiffpatch, faker and OpenTelemetry (security) ([#816](https://github.com/loopingz/webda.io/issues/816)) ([f082ab8](https://github.com/loopingz/webda.io/commit/f082ab8926ae1b54e0da009d8ebd9ce6d5d33158))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.6
    * @webda/models bumped to 4.0.0-beta.6
    * @webda/test bumped to 4.0.0-beta.6
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.6
    * @webda/models bumped to 4.0.0-beta.6

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/versioning-v4.0.0-beta.4...versioning-v4.0.0-beta.5) (2026-10-08)


### Bug Fixes

* **packaging:** point every package's repository at its monorepo folder ([#812](https://github.com/loopingz/webda.io/issues/812)) ([3717b73](https://github.com/loopingz/webda.io/commit/3717b73c7a7b91348057d84c8e64ecf840c75cb1))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.5
    * @webda/models bumped to 4.0.0-beta.5
    * @webda/test bumped to 4.0.0-beta.5
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.5
    * @webda/models bumped to 4.0.0-beta.5

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/versioning-v4.0.0-beta.3...versioning-v4.0.0-beta.4) (2026-10-08)


### Bug Fixes

* **versioning:** support documents with a `_t` key ([#797](https://github.com/loopingz/webda.io/issues/797)) ([ff2d55e](https://github.com/loopingz/webda.io/commit/ff2d55e05c7e42f7fec3c3258a0189486554cee6))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.4
    * @webda/models bumped to 4.0.0-beta.4
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.4
    * @webda/models bumped to 4.0.0-beta.4

## [4.0.0-beta.3](https://github.com/loopingz/webda.io/compare/versioning-v4.0.0-beta.1...versioning-v4.0.0-beta.3) (2026-10-05)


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

### Features

* build on TypeScript 7.1; delete @webda/ts-plugin and ts-patch ([0008e97](https://github.com/loopingz/webda.io/commit/0008e97919524d44528a8e3e89ee27cfaa2ee93b))
* **versioning:** add a library to create patch on objects ([a366fb5](https://github.com/loopingz/webda.io/commit/a366fb5df0f0eb1ca9e26fbb91ebe33e65dd4a89))


### Bug Fixes

* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.3
    * @webda/models bumped to 4.0.0-beta.3
    * @webda/test bumped to 4.0.0-beta.3
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.3
    * @webda/models bumped to 4.0.0-beta.3

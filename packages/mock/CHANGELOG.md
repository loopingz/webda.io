# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/mock-v4.0.0-rc.2...mock-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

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

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/mock-v4.0.0-rc.1...mock-v4.0.0-rc.2) (2026-12-12)


### Bug Fixes

* **mock:** fill relation fields and skip internal fields ([6bbff2f](https://github.com/loopingz/webda.io/commit/6bbff2f5edff12a592afedcebfff0b43da90fd64)), closes [#1122](https://github.com/loopingz/webda.io/issues/1122)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/models bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2
  * peerDependencies
    * @webda/core bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/mock-v4.0.0-beta.14...mock-v4.0.0-rc.1) (2026-11-14)


### Features

* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/models bumped to 4.0.0-rc.1
  * devDependencies
    * @webda/core bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1
  * peerDependencies
    * @webda/core bumped to 4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/mock-v4.0.0-beta.13...mock-v4.0.0-beta.14) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/models bumped to 4.0.0-beta.14
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.14
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/mock-v4.0.0-beta.12...mock-v4.0.0-beta.13) (2026-11-04)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/models bumped to 4.0.0-beta.13
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.13

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/mock-v4.0.0-beta.11...mock-v4.0.0-beta.12) (2026-10-22)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/models bumped to 4.0.0-beta.12
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.12
    * @webda/test bumped to 4.0.0-beta.8
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.12

## [4.0.0-beta.11](https://github.com/loopingz/webda.io/compare/mock-v4.0.0-beta.10...mock-v4.0.0-beta.11) (2026-10-16)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/models bumped to 4.0.0-beta.11
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.11
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.11

## [4.0.0-beta.10](https://github.com/loopingz/webda.io/compare/mock-v4.0.0-beta.9...mock-v4.0.0-beta.10) (2026-10-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/models bumped to 4.0.0-beta.10
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.10
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.10

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/mock-v4.0.0-beta.8...mock-v4.0.0-beta.9) (2026-10-14)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/models bumped to 4.0.0-beta.9
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.9
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.9

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/mock-v4.0.0-beta.7...mock-v4.0.0-beta.8) (2026-10-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/models bumped to 4.0.0-beta.8
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.8
    * @webda/test bumped to 4.0.0-beta.7
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.8

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/mock-v4.0.0-beta.6...mock-v4.0.0-beta.7) (2026-10-11)


### Features

* stable and documented configuration secret encryption ([#837](https://github.com/loopingz/webda.io/issues/837)) ([55fad94](https://github.com/loopingz/webda.io/commit/55fad94e96537c0b44ade1cdfb88e4b5e6c6035b))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/models bumped to 4.0.0-beta.7
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.7
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.7

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/mock-v4.0.0-beta.5...mock-v4.0.0-beta.6) (2026-10-09)


### Bug Fixes

* **deps:** upgrade nodemailer, deepmerge-ts, jsondiffpatch, faker and OpenTelemetry (security) ([#816](https://github.com/loopingz/webda.io/issues/816)) ([f082ab8](https://github.com/loopingz/webda.io/commit/f082ab8926ae1b54e0da009d8ebd9ce6d5d33158))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/models bumped to 4.0.0-beta.6
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.6
    * @webda/test bumped to 4.0.0-beta.6
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.6

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/mock-v4.0.0-beta.4...mock-v4.0.0-beta.5) (2026-10-08)


### Bug Fixes

* **packaging:** point every package's repository at its monorepo folder ([#812](https://github.com/loopingz/webda.io/issues/812)) ([3717b73](https://github.com/loopingz/webda.io/commit/3717b73c7a7b91348057d84c8e64ecf840c75cb1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/models bumped to 4.0.0-beta.5
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.5
    * @webda/test bumped to 4.0.0-beta.5
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.5

## [4.0.0-beta.4](https://github.com/loopingz/webda.io/compare/mock-v4.0.0-beta.3...mock-v4.0.0-beta.4) (2026-10-08)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/models bumped to 4.0.0-beta.4
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.4
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.4

## [4.0.0-beta.3](https://github.com/loopingz/webda.io/compare/mock-v4.0.0-beta.1...mock-v4.0.0-beta.3) (2026-10-05)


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
* **mock:** add @webda/mock — coherent mock-data generation for models ([#761](https://github.com/loopingz/webda.io/issues/761)) ([c15a9b1](https://github.com/loopingz/webda.io/commit/c15a9b1b301ff42d99eac61affde6874dd78a0e4))


### Bug Fixes

* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/models bumped to 4.0.0-beta.3
  * devDependencies
    * @webda/core bumped to 4.0.0-beta.3
    * @webda/test bumped to 4.0.0-beta.3
  * peerDependencies
    * @webda/core bumped to 4.0.0-beta.3

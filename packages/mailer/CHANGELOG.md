# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/mailer-v4.0.0-rc.2...mailer-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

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

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/mailer-v4.0.0-rc.1...mailer-v4.0.0-rc.2) (2026-12-12)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/templates bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/mailer-v4.0.0-beta.14...mailer-v4.0.0-rc.1) (2026-11-14)


### Features

* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.1
    * @webda/templates bumped to 4.0.0-rc.1
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.1
    * @webda/test bumped to 4.0.0-rc.1
    * @webda/workout bumped to 4.0.0-rc.1

## [4.0.0-beta.14](https://github.com/loopingz/webda.io/compare/mailer-v4.0.0-beta.13...mailer-v4.0.0-beta.14) (2026-11-10)


### Bug Fixes

* **mailer:** declare nodemailer transport options in MailerParameters ([#1060](https://github.com/loopingz/webda.io/issues/1060)) ([7e4afb6](https://github.com/loopingz/webda.io/commit/7e4afb646b0f81de90403391c91dfe2bd9d40fe7))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.14
    * @webda/templates bumped to 4.0.0-beta.14
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.14

## [4.0.0-beta.13](https://github.com/loopingz/webda.io/compare/mailer-v4.0.0-beta.12...mailer-v4.0.0-beta.13) (2026-11-04)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.13
    * @webda/templates bumped to 4.0.0-beta.13
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.13
    * @webda/test bumped to 4.0.0-beta.9
    * @webda/workout bumped to 4.0.0-beta.7

## [4.0.0-beta.12](https://github.com/loopingz/webda.io/compare/mailer-v4.0.0-beta.11...mailer-v4.0.0-beta.12) (2026-10-22)


### ⚠ BREAKING CHANGES

* Webda/Mailer moved to @webda/mailer

### Features

* @webda/templates and @webda/mailer, keep only mailer contracts in core ([#58](https://github.com/loopingz/webda.io/issues/58)) ([#984](https://github.com/loopingz/webda.io/issues/984)) ([58e6ee6](https://github.com/loopingz/webda.io/commit/58e6ee6cddf42f58776d18a4c94fc2528846d6e2))


### Bug Fixes

* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-beta.12
    * @webda/templates bumped to 4.0.0-beta.12
  * devDependencies
    * @webda/compiler bumped to 4.0.0-beta.12
    * @webda/test bumped to 4.0.0-beta.8
    * @webda/workout bumped to 4.0.0-beta.6

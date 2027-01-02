# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/react-email-v4.0.0-rc.2...react-email-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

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

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/react-email-v4.0.0-rc.1...react-email-v4.0.0-rc.2) (2026-12-12)


### Features

* **react-email:** react-email template engine and precompile command ([#860](https://github.com/loopingz/webda.io/issues/860)) ([#987](https://github.com/loopingz/webda.io/issues/987)) ([ed588cb](https://github.com/loopingz/webda.io/commit/ed588cbae5d384b25d7b2e0cddcef50cf4b7480a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/templates bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2

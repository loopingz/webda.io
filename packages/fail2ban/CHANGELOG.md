# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/fail2ban-v4.0.0-rc.2...fail2ban-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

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

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/fail2ban-v4.0.0-rc.1...fail2ban-v4.0.0-rc.2) (2026-12-12)


### Features

* **fail2ban:** add Fail2Ban and abstracted CAPTCHA module ([#1232](https://github.com/loopingz/webda.io/issues/1232)) ([fe29489](https://github.com/loopingz/webda.io/commit/fe2948994e1af29a885d12b03d14a74a918b71a6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/cache bumped to 4.0.0-rc.2
    * @webda/core bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.2
  * devDependencies
    * @webda/compiler bumped to 4.0.0-rc.2
    * @webda/test bumped to 4.0.0-rc.2

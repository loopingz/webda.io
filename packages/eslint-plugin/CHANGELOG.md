# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/eslint-plugin-v4.0.0-rc.2...eslint-plugin-v4.0.0-rc.3) (2027-01-02)


### ⚠ BREAKING CHANGES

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

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/eslint-plugin-v4.0.0-rc.1...eslint-plugin-v4.0.0-rc.2) (2026-12-12)


### Features

* **lint:** add @webda/eslint-plugin and webdac lint command ([efcd26f](https://github.com/loopingz/webda.io/commit/efcd26fb8add43ea573704727ffa027f6d3a7137))


### Bug Fixes

* **lint,ci:** register @webda/eslint-plugin in release-please and fix Windows path/symlink tests ([320fc30](https://github.com/loopingz/webda.io/commit/320fc302cd181101b550fa8b7986266d7e681f41))
* **lint:** auto-build eslint-plugin in CI and exempt permission hooks/benches ([54ff01f](https://github.com/loopingz/webda.io/commit/54ff01f2f008df6d49a3d27ed845621f86cbdf23))
* **lint:** synchronize parallel @webda/eslint-plugin auto-build in eslint.config.js ([0c920e2](https://github.com/loopingz/webda.io/commit/0c920e29b5cf2fe8a926e4e78017272405080920))

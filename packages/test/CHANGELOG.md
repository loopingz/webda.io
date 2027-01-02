# Changelog

## [4.0.0-rc.3](https://github.com/loopingz/webda.io/compare/test-v4.0.0-rc.2...test-v4.0.0-rc.3) (2027-01-02)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/decorators bumped to 4.0.0-rc.2
    * @webda/workout bumped to 4.0.0-rc.3

## [4.0.0-rc.2](https://github.com/loopingz/webda.io/compare/test-v4.0.0-rc.1...test-v4.0.0-rc.2) (2026-12-12)


### Bug Fixes

* **core:** make sinon optional in WebdaTest, fall back to webda.config.json, and sanitize log filenames ([fa2dea8](https://github.com/loopingz/webda.io/commit/fa2dea8712cca889e33da52f619255a21a5fbbe7))
* **test:** preserve test method name on testExecutor for failure logs ([8b7d1a3](https://github.com/loopingz/webda.io/commit/8b7d1a3942b70a74ad28a6060163f69e85028377))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/workout bumped to 4.0.0-rc.2

## [4.0.0-rc.1](https://github.com/loopingz/webda.io/compare/test-v4.0.0-beta.9...test-v4.0.0-rc.1) (2026-11-14)


### Features

* first release candidate of Webda 4.0, npm version badge in package READMEs ([#1083](https://github.com/loopingz/webda.io/issues/1083)) ([0cf8a55](https://github.com/loopingz/webda.io/commit/0cf8a554f58ca40ee65f2dd991aa370647aab49a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/decorators bumped to 4.0.0-rc.1
    * @webda/workout bumped to 4.0.0-rc.1

## [4.0.0-beta.9](https://github.com/loopingz/webda.io/compare/test-v4.0.0-beta.8...test-v4.0.0-beta.9) (2026-11-04)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/decorators bumped to 4.0.0-beta.6
    * @webda/workout bumped to 4.0.0-beta.7

## [4.0.0-beta.8](https://github.com/loopingz/webda.io/compare/test-v4.0.0-beta.7...test-v4.0.0-beta.8) (2026-10-22)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/workout bumped to 4.0.0-beta.6

## [4.0.0-beta.7](https://github.com/loopingz/webda.io/compare/test-v4.0.0-beta.6...test-v4.0.0-beta.7) (2026-10-12)


### Bug Fixes

* enable strict mode in hawk offline and test ([#873](https://github.com/loopingz/webda.io/issues/873)) ([79a83c9](https://github.com/loopingz/webda.io/commit/79a83c981b538176a77207e91d034e81c23478b7))

## [4.0.0-beta.6](https://github.com/loopingz/webda.io/compare/test-v4.0.0-beta.5...test-v4.0.0-beta.6) (2026-10-09)


### Bug Fixes

* **cache,test:** declare the packages they import at runtime ([#814](https://github.com/loopingz/webda.io/issues/814)) ([a86c50e](https://github.com/loopingz/webda.io/commit/a86c50e17367c6b6201524470e0d9f4a79a13e04))

## [4.0.0-beta.5](https://github.com/loopingz/webda.io/compare/test-v4.0.0-beta.3...test-v4.0.0-beta.5) (2026-10-08)


### Bug Fixes

* **packaging:** point every package's repository at its monorepo folder ([#812](https://github.com/loopingz/webda.io/issues/812)) ([3717b73](https://github.com/loopingz/webda.io/commit/3717b73c7a7b91348057d84c8e64ecf840c75cb1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/decorators bumped to 4.0.0-beta.5
    * @webda/workout bumped to 4.0.0-beta.5

## [4.0.0-beta.3](https://github.com/loopingz/webda.io/compare/test-v4.0.0-beta.1...test-v4.0.0-beta.3) (2026-10-05)


### Features

* add @webda/test module ([158a343](https://github.com/loopingz/webda.io/commit/158a343461d83ae0ffebe4b71983a850b0a7ab26))
* add codemod system ([bbc3086](https://github.com/loopingz/webda.io/commit/bbc3086c1bd4e5c9a7ec9a2ed14772cd8edbf477))
* add formatting for context ([54dee1e](https://github.com/loopingz/webda.io/commit/54dee1e09da052c5daba778bc45bccff15d033f4))
* add new @webda/decorators module ([7c222f1](https://github.com/loopingz/webda.io/commit/7c222f19bd70891c688ed00c360f5733a94a2b7e))
* add the test method in after/beforeEach ([dd830e5](https://github.com/loopingz/webda.io/commit/dd830e527406e40ec1d43e5bcd4afbd6786f4c3c))
* improve caching module ([08b2db5](https://github.com/loopingz/webda.io/commit/08b2db5d96cc4553d5ff2919cbf00287192b4ff6))
* move iterator consumers to @webda/test ([18cdecd](https://github.com/loopingz/webda.io/commit/18cdecddf1ec3c57e5fb733f8fffc491f0f39a81))
* move to node 22 ([21daf46](https://github.com/loopingz/webda.io/commit/21daf46c54d4e3912ad1b545e1ce89b9a6a84c35))
* move to pnpm and disable many modules for now ([ea953b7](https://github.com/loopingz/webda.io/commit/ea953b7faaa47d70bc8136b39e9a3d3336655214))
* update @webda/test to use new annotations ([15e8b30](https://github.com/loopingz/webda.io/commit/15e8b30506043fb9cfe6ac544c0093496a07d6fc))
* WebdaQLString&lt;T&gt; branded type + ts-plugin compile-time validator ([#772](https://github.com/loopingz/webda.io/issues/772)) ([f0c14c1](https://github.com/loopingz/webda.io/commit/f0c14c1d5511b6f5e4f52633a23b3d2fe07b86c1))


### Bug Fixes

* move tsc-esm to TS5 decorators ([f626693](https://github.com/loopingz/webda.io/commit/f6266932742d87e7cc591ed9433eee22209977f6))
* unit test models relations ([2d160f1](https://github.com/loopingz/webda.io/commit/2d160f18d2139b362e8a12f935e15eaad27a808a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @webda/decorators bumped to 4.0.0-beta.3
    * @webda/workout bumped to 4.0.0-beta.3

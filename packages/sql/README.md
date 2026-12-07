# @webda/sql module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/sql)](https://www.npmjs.com/package/@webda/sql)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

[![npm](https://img.shields.io/npm/v/@webda/sql)](https://www.npmjs.com/package/@webda/sql)

Engine-neutral "one JSON document per row" store for Webda: a `uuid` key column and a `data` JSON column per
table, CRUD and conditional writes, WebdaQL translated to SQL, class filtering through the stored `__type`,
bulk `deleteMany` / `updateMany`, native aggregations and the raw access used by the migration commands.

The package carries no database driver. An engine provides a `SQLDialect` (the syntax of every JSON fragment:
placeholders, JSON paths, type tests, merges, DDL) and a `SQLStore` subclass holding the connection:
see `@webda/postgres` (`PostgresDialect`, JSONB) and `@webda/sqlite` (`SQLiteDialect`, JSON1 on `node:sqlite`).

It also holds the engine-neutral part of the **typed table** stores (`src/relational`): `RelationalDialect`,
the additive schema sync planner and `RelationalSchemaManager`, `TableMapping` (objects to typed rows and junction
rows), `SQLColumnComparisonExpression`, `RelationalRepository` and `RelationalStoreSupport`, consumed by
`PostgresRelationalStore` (`@webda/postgres`) and `SQLiteRelationalStore` (`@webda/sqlite`) on top of the
`RelationalSchemaPlan` of `@webda/sql-schema`, and the multi-version registry those stores use to share one database
between several application versions: the `Webda/SchemaVersion` model (stored by the `Registry`),
`SchemaVersionRegistry` (live versions, compatibility check, heartbeat, retire), `SchemaIncompatibleError`, the
contract planner (`planContract`) and the `schema check | contract | retire | backfill` commands.

<!-- README_FOOTER -->

## Sponsors

<!--
Support this project by becoming a sponsor. Your logo will show up here with a link to your website. [Become a sponsor](mailto:sponsor@webda.io)
-->

Arize AI is a machine learning observability and model monitoring platform. It helps you visualize, monitor, and explain your machine learning models. [Learn more](https://arize.com)

[<img src="https://webda.io/img/sponsors/arize.svg" width="200">](https://arize.com)

Loopingz is a software development company that provides consulting and development services. [Learn more](https://loopingz.com)

[<img src="https://webda.io/img/sponsors/loopingz.png" width="200">](https://loopingz.com)

Tellae is an innovative consulting firm specialized in cities transportation issues. We provide our clients, both public and private, with solutions to support your strategic and operational decisions. [Learn more](https://tellae.fr)

[<img src="https://webda.io/img/sponsors/tellae.svg" width="200">](https://tellae.fr)

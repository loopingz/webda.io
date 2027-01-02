# @webda/templates module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/templates)](https://www.npmjs.com/package/@webda/templates)

[![GitHub Discussions](https://img.shields.io/github/discussions/loopingz/webda.io)](https://github.com/loopingz/webda.io/discussions)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

[![npm](https://img.shields.io/npm/v/@webda/templates)](https://www.npmjs.com/package/@webda/templates)

Template engine registry and rendering helpers for Webda. Ships a `mustache` engine; other engines register
themselves with `registerTemplateEngine(name, engine)`.

## Parameters

The parameters of `Webda/TemplateService`:

<!-- webda-parameters: templates Webda/TemplateService -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `cache` | boolean | `true` | Cache compiled templates, always disabled in debug mode |
| `engine` | string | `"mustache"` | Engine winning when several handle the same extension |
| `engines` | object | `{}` | Engine options, keyed by engine name, passed to the engine `configure` |
| `folders` | string[] | `["./templates"]` | Folders to look templates into, in priority order |

<!-- /webda-parameters -->

## Multi-part files

An engine defining `parts(path, options?): Promise<string[]>` is multi-part: one file provides several parts (for example `html`, `subject` and `text`). The renderer lists them with `parts()` and calls `load(path, { part })` for each one, with no `partials`.

A compiled template is cached by file and shared by every call: `compile` and `load` receive the partials of the folders or the part, and the options of a call (`locale`, `partials`…) are the second argument of the function they return.

For a part `NAME/part`, per locale candidate, the lookup order is:

1. the part files (`NAME/[locale/]part.<ext>`, multi-part extensions excluded),
2. `NAME/[locale/]email.<ext>`,
3. `NAME[.locale].<ext>`.

The multi-part file is used only when `parts()` lists the requested part. A `NAME.<ext>` is also a single template, loaded with `part: undefined`. Other files with a multi-part extension next to `email.<ext>` (layouts, `_footer`...) are never parts.

See `@webda/react-email` for an engine that exposes a `.tsx` file this way.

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

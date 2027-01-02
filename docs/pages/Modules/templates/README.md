---
sidebar_label: "@webda/templates"
---
# templates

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

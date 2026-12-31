# @webda/content-mapper module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/content-mapper)](https://www.npmjs.com/package/@webda/content-mapper)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-content-mapper -->
[![Webda Content Mapper](https://i.ytimg.com/vi/O7_G_ooptQA/hqdefault.jpg)](https://www.youtube.com/watch?v=O7_G_ooptQA)
<!-- /webda-video -->

Webda's compile-time code generation, as a [TypeScript 7.1 content mapper](https://webda.io/contribute/TypeScript%207%20Content%20Mappers).

TypeScript 7 removed custom emit transformers, `ts-patch` and language-service plugins. This package replaces them
with the supported mechanism: it rewrites model and service sources (`*.model.ts`, `*.service.ts`) into ordinary
TypeScript before the compiler sees them, with span maps so diagnostics, hover and rename still land on the authored
text.

You rarely use it directly: `webdac build` (from `@webda/compiler`) runs it for you.

## What it generates

| Generator        | Output                                                                                                                                                                                                                             |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accessors`      | Typed accessors that coerce on assignment (`user.createdAt = "2020-01-01"` stores a `Date`) and relations                                                                                                                          |
| `behaviors`      | Members of the [Behaviors](https://webda.io/docs/Concepts/Models/Behaviors) attached to a model                                                                                                                                    |
| `qlValidator`    | Compile-time validation of `WebdaQLString<T>` queries, reported as TypeScript diagnostics; a sealed field in a query, in a `getPermissionQuery` or under an `@Index` / `@Unique` tag is a warning (`webda9004` in `tsc`/IDE diagnostics, logged as `WQL9004` by `webdac build`); a value interpolated between quotes (`` `name = '${name}'` ``) is an error (`webda9005`), as the rewrite adds the quotes, and so is a template with a value in a concatenation (`webda9006`), which is not rewritten |

An initial value must have the declared type of the attribute, as in any class: `createdAt: Date = new Date("2020-01-01")`.
Only an assignment is coerced. The initial value is computed once for each instance, where the attribute is declared, as
the one of any field: `createdAt: Date = new Date()` is the date the object was built at, it is part of `toJSON()`, and an
attribute set to `null` or `undefined` afterwards stays empty. A class with such an attribute has a `#private` member in
its `.d.ts`.

The attribute needs its declared type: `createdAt = new Date()` is refused (`WQL9007`), as nothing would convert the text
a stored value is restored from. Declare `createdAt: Date = new Date()`.

The rest of the declaration is kept:

- `private`, `protected`, `readonly` and `override` apply as on any attribute. A `readonly` one is still converted when a
  stored value is restored. If a base class declares it without `readonly`, its constructor cannot assign it (`TS2540`),
  with or without the `override` keyword: give it an initial value. An attribute that is `readonly` in a base
  class, and not where it is declared again, only accepts its own type: `Date`, and not a `string`.
- Its decorators run and are told that they decorate a field (`context.kind` is `"field"`). What `@NotEnumerable` hides
  stays hidden, unless a subclass declares the attribute again without it. With the standard decorators, what they do to
  an instance happens where the attribute is declared, after the attributes above it and after its initial value.
- An `abstract` attribute has no accessor: the one that implements it has.

An attribute that cannot have its accessor is an error (`WQL9007` in `webdac build`, `webda9007` in `tsc` and the editor):
its values would be stored without being converted. Export the class or the type the message names from the module that the
file imports the attribute type from. A relation is converted when it is the type of the attribute, alone or with `null`
and `undefined` (`author: ModelLink<User> | null`): among other types (`ModelLink<User> | string`,
`ModelLink<User> | ModelLink<Group>`) it is refused with the same error.

An attribute typed by a [Behavior](https://webda.io/docs/Concepts/Models/Behaviors) whose class cannot be imported in the
file is an error too (`WQL9009`): it would not be attached to its Behavior.

A `#private` member of a model is a warning (`WQL9008`): the methods that use it throw on the
[editable form](../../docs/pages/Modules/models/Lifecycle.md#what-the-editable-model-does-not-see) of the model, which actions run on. Declare
it with the `private` keyword.

The generated `toJSON()` carries the `Symbol.for("webda.generated")` property, so that a save tells it from a `toJSON()`
that the model wrote to decide what is stored.

It also discovers the Webda objects of a project and produces the JSON schemas of models, services and operations
used in `webda.module.json`.

## Editor support

Starting in `typescript@7.1.0-dev.20261102.1`, `tsgo` rejects content mapper extensions that end in `.ts` (`TS18066`).
You can choose between two strategies depending on whether you prefer standard `.ts` file suffixes or an unmodified `tsc` binary:

### Strategy A: Keep `.model.ts` / `.service.ts` with `patchTsc` (Default)

Patch the installed native `tsc` binary so compound `.model.ts` and `.service.ts` extensions remain allowed in `tsc` and `tsc --lsp`:

```sh
node node_modules/@webda/content-mapper/lib/patch-tsc.js
```

Windows refuses to replace a `tsc.exe` that is running: the patch waits for a few seconds, then fails. Stop the builds in watch
mode and the TypeScript server of the editor before you run it.

Then register `.model.ts` and `.service.ts` in `tsconfig.json`:

```jsonc
{
  "contentMappers": [{ "package": "@webda/content-mapper", "extensions": [".model.ts", ".service.ts"] }]
}
```

### Strategy B: Use `.model.wts` / `.service.wts` with `outputExtensions` (Unmodified `tsc`)

If you prefer not to patch the `tsc` binary, use `.model.wts` and `.service.wts` source suffixes and configure `outputExtensions` in `@webda/content-mapper`'s manifest (or your mapper wrapper) so emitted files and ESM imports remain `./user.model.js` and `./query.service.js`:

```jsonc
// tsconfig.json
{
  "contentMappers": [{ "package": "@webda/content-mapper", "extensions": [".model.wts", ".service.wts"] }]
}
```

```jsonc
// package.json
{
  "typescript": {
    "contentMapper": {
      "exec": ["node", "lib/server.js"],
      "compilerOptions": ["module", "target"],
      "outputExtensions": {
        ".model.wts": ".model.js",
        ".service.wts": ".service.js",
        ".flow.wts": ".flow.js"
      }
    }
  }
}
```

> Note: With `.wts` files, configure your editor and tools (e.g. VS Code `"files.associations": { "*.wts": "typescript" }`, ESLint, Prettier) to treat `*.wts` as TypeScript.

Content mappers run external code, so TypeScript asks you to trust them: `tsc --runExternalCode` on the command line,
`initializationOptions.runExternalCode` for the language server.

Errors are reported in the file you wrote, by the editor and by `webdac build` alike. One in the generated code is on
what caused it: the property, the class or the query.

A model or service declared in a file without a mapped suffix (`.model.ts` / `.service.ts` or `.model.wts` / `.service.wts`) is never transformed: `webdac
build` fails and names the file to rename (`WEBDA_STRICT_FILE_NAMING=0` downgrades it to a warning while migrating).

## Tests with Vitest

The Vite plugin applies the same generators, so specs exercise the code `webdac build` emits:

```typescript title="vitest.config.ts"
import { webdaContentMapper } from "@webda/content-mapper/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [webdaContentMapper()]
});
```

Vitest keeps the transformed files on disk (`fsModuleCache`). They are not used again after a change of the plugin, of the
`tsconfig.json` or of any file of its program, as the types of the other files decide what is generated.

## Entry points

| Export                                | Use                                                        |
| ------------------------------------- | ---------------------------------------------------------- |
| `@webda/content-mapper`               | Generators, `WarmSession`, `runTwoPass`, schema generation |
| `@webda/content-mapper/server`        | The content mapper process started by TypeScript           |
| `@webda/content-mapper/vite`          | The `webdaContentMapper()` Vite/Vitest plugin              |
| `@webda/content-mapper/coercions`     | The default coercion rules                                 |
| `@webda/content-mapper/schema-worker` | Schema generation in a worker thread                       |

Requires TypeScript `>=7.1`.

## See also

- [Compiler plugins](https://webda.io/docs/Modules/compiler/Plugins)
- [Why we chose content mappers](https://webda.io/contribute/TypeScript%207%20Content%20Mappers)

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

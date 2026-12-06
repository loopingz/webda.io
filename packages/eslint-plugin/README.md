# @webda/eslint-plugin module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/eslint-plugin)](https://www.npmjs.com/package/@webda/eslint-plugin)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

ESLint plugin enforcing Webda.io architecture and code style best practices.

## Installation

```bash
pnpm add -D @webda/eslint-plugin
```

## Usage (Flat Config)

Use the `recommended` or `strict` preset in `eslint.config.js`:

```js
import webda from "@webda/eslint-plugin";

export default [webda.configs.recommended];
```

## Rules

| Rule | Description | `recommended` | `strict` |
| --- | --- | --- | --- |
| `webda/model-extends-core-model` | Models decorated with `@Model` must extend `CoreModel` | `error` | `error` |
| `webda/model-action-decorator` | Model actions must use the proper action decorator | `error` | `error` |
| `webda/no-manual-service-instantiation` | Never manually instantiate services (`new MyService()`); use DI. Exact with type information, see below | `error` | `error` |
| `webda/no-service-constructor-di` | Avoid constructor-based DI in services; use `@Inject` property injection | `error` | `error` |
| `webda/service-bean-decorator` | Services must be registered: `@Bean`/`@Modda` decorator or `@WebdaModda` JSDoc tag | `warn` | `error` |
| `webda/prefer-operation-over-route` | Prefer `@Operation` over raw `@Route` declarations, unless the route needs the raw body, headers, a redirect, a stream or `HEAD` | `warn` | `error` |
| `webda/prefer-model-permissions` | A service operation that checks the caller by hand and touches one model belongs on the model (`canAct`, `getPermissionQuery`, `@Action`) | `warn` | `error` |
| `webda/operation-typing` | Operations should declare explicit input/output types | `warn` | `error` |
| `webda/prefer-use-log` | Use `useLog` from `@webda/workout` instead of `console` | `warn` | `error` |
| `webda/prefer-webda-error` | Throw `WebdaError` subclasses instead of generic `Error` | `warn` | `error` |

### Model permissions over service guards

`webda/prefer-model-permissions` flags an `@Operation` of a service that checks the caller itself
(`this.caller()`, `this.owned(id)`, `assertAllowed()`, `object.owner !== userId`) and persists through one model only.
Its REST route is guarded, but GraphQL, gRPC, MCP and the generic model routes ask the model's `canAct`, which knows
nothing of the check. Move the rule into the model and the verb into an `@Action`:

```ts
// Flagged
@Operation({ rest: { method: "delete", path: "/templates/{uuid}" } })
async deleteTemplate(uuid: string) {
  const template = await Template.ref(uuid).get();
  if (template.owner !== this.caller()) throw new WebdaError.Forbidden("Not yours");
  await template.delete();
}

// On the model instead: every transport enforces it, and DELETE /templates/{uuid} comes for free
static async canAct(context: IOperationContext, action: string, object?: Template) {
  return object?.owner === context.getCurrentUserId() || "Not yours";
}
```

Operations touching several models (a cross-model workflow) and those that already ask the model
(`checkModelPermission`, `queryModelWithPermissions`, `canAct`) are not flagged. Methods of the same class that the
operation calls are followed. Options: `guards` (the check calls), `ownerFields` (the compared fields) and
`allowedModels` (default `["User"]`, the caller's own record; add a secret-bearing model deliberately kept without
`canAct`).

### Type information

`webda/no-manual-service-instantiation` judges a class declared in the same file by what it extends. For an imported
class, it asks the type checker when the files are linted with type information, and otherwise falls back to the
name (`*Service`, `*Store`), which also matches plain helper classes:

```js
export default [{ languageOptions: { parserOptions: { projectService: true } } }, webda.configs.recommended];
```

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

---
sidebar_label: "@webda/eslint-plugin"
---
# eslint-plugin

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
| `webda/no-manual-service-instantiation` | Never manually instantiate services (`new MyService()`); use DI | `error` | `error` |
| `webda/no-service-constructor-di` | Avoid constructor-based DI in services; use `@Inject` property injection | `error` | `error` |
| `webda/no-load-parameters` | `loadParameters()` is never called; declare defaults with `@default` or in the `load()` of the parameters class | `warn` | `error` |
| `webda/model-attribute-visibility` | A `_` attribute of a model needs `@readOnly` (or `readonly`), a `__` one `@serverOnly`: the prefix alone does not keep them out of the schemas | `warn` | `error` |
| `webda/service-bean-decorator` | Services must be decorated with `@Bean` | `warn` | `error` |
| `webda/prefer-operation-over-route` | Prefer `@Operation` over raw `@Route` declarations | `warn` | `error` |
| `webda/operation-typing` | Operations should declare explicit input/output types | `warn` | `error` |
| `webda/prefer-use-log` | Use `useLog` from `@webda/workout` instead of `console` | `warn` | `error` |
| `webda/prefer-webda-error` | Throw `WebdaError` subclasses instead of generic `Error` | `warn` | `error` |

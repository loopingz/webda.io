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

```ts title="eslint.config.js"
import webda from "@webda/eslint-plugin";

export default [webda.configs.recommended];
```

## Rules

| Rule                                    | Description                                                                                                                                                   | `recommended` | `strict` |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | -------- |
| `webda/model-extends-core-model`        | A class of a model file (`*.model.ts` or under `models/`) must extend a model class                                                                | `error`       | `error`  |
| `webda/model-action-decorator`          | Model actions must use the proper action decorator                                                                                                            | `error`       | `error`  |
| `webda/no-manual-service-instantiation` | Never manually instantiate services (`new MyService()`); use DI                                                                                               | `error`       | `error`  |
| `webda/no-service-constructor-di`       | Avoid constructor-based DI in services; use `@Inject` property injection                                                                                      | `error`       | `error`  |
| `webda/no-load-parameters`              | `loadParameters()` is never called; declare defaults with `@default` or in the `load()` of the parameters class                                               | `warn`        | `error`  |
| `webda/prefer-default-tag`              | A literal default (`this.x ??= 30` in the `load()` of a parameters class) belongs in a `@default` tag on the parameter                                        | `warn`        | `error`  |
| `webda/model-attribute-visibility`      | A `_` attribute of a model needs `@readOnly` (or `readonly`), a `__` one `@serverOnly` or `@critical`: the prefix alone does not keep them out of the schemas | `warn`        | `error`  |
| `webda/no-critical-read`                | A `@critical` attribute (credential, key material) is read by name only in the class declaring it and its subclasses                                          | `error`       | `error`  |
| `webda/service-bean-decorator`          | Services must be decorated with `@Bean`                                                                                                                       | `warn`        | `error`  |
| `webda/prefer-operation-over-route`     | Prefer `@Operation` over raw `@Route` declarations                                                                                                            | `warn`        | `error`  |
| `webda/operation-typing`                | Operations should declare explicit input/output types                                                                                                         | `warn`        | `error`  |
| `webda/prefer-use-log`                  | Use `useLog` from `@webda/workout` instead of `console`                                                                                                       | `warn`        | `error`  |
| `webda/prefer-webda-error`              | Throw `WebdaError` subclasses instead of generic `Error`                                                                                                      | `warn`        | `error`  |

### `webda/no-critical-read`

A `@critical` attribute never travels with its object: reading it by name is the one way to take it out. The rule
reports such a read (`user.password.__hash`, `user.password["__hash"]`, `const { __hash } = password`) outside of the
class that declares the attribute and of the classes extending it. A write, a `delete`, a read through `this` and a
test file are not reported.

```
__hash is a critical attribute of Password: use a method of Password, or disable this rule with a reason
```

Code that has to move the value as it is says so on the line, which makes these places easy to list:

```typescript fragment
// eslint-disable-next-line webda/no-critical-read -- key rotation moves the stored ciphertext as it is
const { __ciphertext } = value;
```

The rule knows the attributes by name, without type information: it reads the `critical` entry that `webdac build`
writes in the `webda.module.json` of the linted package and of the Webda modules it depends on. Build before linting, and
expect a report on an unrelated object that has an attribute of the same name. The `attributes` option adds attributes
to the ones found:

```js
"webda/no-critical-read": ["error", { attributes: { __apiKey: ["Account"] } }]
```

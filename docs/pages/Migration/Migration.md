# Migration

`webdac code` (from `@webda/compiler`) migrates the application sources to the current Webda version: it moves
imports to the packages that now own them, drops registrations the framework now does for you, annotates the
`_` and `__` attributes of your models (`@readOnly`, `@serverOnly`), and renames the files declaring a model to
`*.model.ts` and those declaring a service to `*.service.ts`. It edits the files
listed by your `tsconfig.json` in place, so commit first.

```bash
webdac code                            # run every migration module
webdac code --module updateImports     # run only one module
```

See [`webdac code`](../Modules/compiler/CodeGen.md) for the migration modules.

The v3 to v4 guides cover the changes `webdac code` does not rewrite:

- [Stores](./Stores-v3-to-v4.md)
- [Authentication](./Authentication-v3-to-v4.md)
- [Cron](./Cron-v3-to-v4.md)

## Node.js

Webda 4 requires the latest security release of Node.js 24 or 26. See [Node.js support](./NodeJS.md) for the reasons
and what it means for your application.

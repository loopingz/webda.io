# Webda.io Agent Guidelines

## Commands

- **Build**: `pnpm run build` (Package) or `pnpm -r run build` (Root).
- **Test**: `pnpm test` (All).
- **Lint/Format**: `pnpm run lint` / `pnpm run format`.

## Code Style & Conventions

- **TypeScript**: ESNext, strict: true. Use ESM imports.
- **Architecture**: DDD. Models (extend `Model` / `UuidModel` in `*.model.ts`) -> Services (`@Bean`).
- **Dependency Injection**: ALWAYS use DI. NEVER manually instantiate Services.
- **Logging**: Use `useLog` from `@webda/workout`.
- **Errors**: Throw `WebdaError` subclasses (import `WebdaError` from `@webda/core`).
- **Naming**: PascalCase (Classes), camelCase (Methods/Vars).
- **Lifecycle**: Respect sync `resolve()` -> async `init()` -> async `stop()` service lifecycle.

## Rules

- **Context**: See `.github/copilot-instructions.md` for deep architectural rules.
- **Files**: Use absolute paths. Do not edit generated files (e.g. \*.schema.json).
- **Config**: Do not modify `package.json`/`tsconfig.json` unless requested.

## Documentation

- **New or updated packages**: Add or update `packages/<pkg>/README.md`, keep [docs/pages/Modules/Modules.md](docs/pages/Modules/Modules.md) updated with a link to `./<pkg>/README.md`, and update relevant concept/security/guide pages under `docs/pages/`.
- **Regenerate module docs & API reference**: Run `pnpm --dir docs run update:readme` and `pnpm --dir docs run update:typedoc` so `docs/pages/Modules/` and `docs/typedoc/` stay in sync.
- **Edit the README of the package, not its page**: `docs/pages/Modules/<pkg>/README.md` is written by `update:typedoc` from `packages/<pkg>/README.md`, at each publication of the site too. A change made in the page only is lost, and CI fails on a page that is not the one generated (`pnpm --dir docs run check:modules`). Commit both after the script: the samples of the page are the ones CI compiles, so the `fragment` and `no-check` words go in the README of the package. Link a guide from a README with its path in the repository (`../../docs/pages/...`): the script turns it into a link of the site.
- **Parameter tables come from the schemas**: Between `<!-- webda-parameters: <package folder> <Service type> -->` and `<!-- /webda-parameters -->`, in a package README or a page, `pnpm --dir docs run update:parameters` writes the table of the parameters of a service (name, type, default, description) from its `webda.module.json`; `only=a,b` and `except=a,b` after the type choose the rows. Fix a wrong description or default in the JSDoc of the parameter, build, then run the script: never edit the table. The default of a table is the `@default` tag of the JSDoc, which nothing compares with the code: keep the tag true. Every parameter of a service must be in the documentation of that service: a row of one of its generated tables, or named as code in the README of its package or in a page of `docs/pages/Modules/<pkg>/` that also names the service as code (for `core`, any page but the migration guides and the pages of the other packages). `pnpm --dir docs run check:modules` fails on one that is not (`node parameters.js --coverage`). Add the table, with `only=` for the parameters a service inherits; list a parameter with its reason in `docs/parameters-undocumented.json` only when it is left out on purpose (an internal one, one with no effect).
- **Verify docs**: Run `pnpm --dir docs test` and `pnpm --dir docs run build` before finishing doc changes to catch broken links or MDX issues.
- **Check the commands**: Run `pnpm --dir docs run check:commands`: every `webda <command>` written as code in a README or a page must be a command that a `@Command` of `packages/*/src` registers, and CI fails on one that is not. The command of an application of an example (`webda post create`), or of Webda 3 in a migration page, is listed with its reason, under its document, in `docs/commands-examples.json`.
- **Check the samples**: Run `pnpm --dir docs run check:snippets` after a build: every `ts` block of `docs/pages` and of the root `README.md` is compiled against the packages, and CI fails on one that does not compile. Write a complete sample when you can. Fence TypeScript as `ts`, never as `js` and never without a language: those blocks are not compiled, and the check fails on one that holds TypeScript syntax or imports a `@webda/*` package, and on a block without a language that holds code: a declaration, a call, the methods of a class (give `text` or `bash` to what is not code). Add `fragment` after the language (```` ```ts fragment ````) for an excerpt that leaves its context out: a function it calls or a decorator it uses must still exist, so import it, or name the ones of the rest of the file in a comment of the block (`// declared elsewhere: sendMail`). Use `no-check` only for code that cannot compile here (Webda 3 code, an error shown on purpose). The rules are at the top of `docs/check-snippets.js`.

FORBIDDEN ITEMS:

- Do not use `npx`

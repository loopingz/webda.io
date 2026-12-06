# Webda.io Agent Guidelines

## Commands

- **Build**: `pnpm run build` (Package) or `pnpm -r run build` (Root).
- **Test**: `pnpm test` (All).
- **Lint/Format**: `pnpm run lint` / `pnpm run format`.

## Code Style & Conventions

- **TypeScript**: ESNext, strict: true. Use ESM imports.
- **Architecture**: DDD. Models (`@Model`) -> Services (`@Bean`).
- **Dependency Injection**: ALWAYS use DI. NEVER manually instantiate Services.
- **Logging**: Use `useLog` from `@webda/workout`.
- **Errors**: Throw `WebdaError` subclasses (import from `@webda/core/errors`).
- **Naming**: PascalCase (Classes), camelCase (Methods/Vars).
- **Lifecycle**: Respect `resolve()` -> `init()` service lifecycle.

## Rules

- **Context**: See `.github/copilot-instructions.md` for deep architectural rules.
- **Files**: Use absolute paths. Do not edit generated files (e.g. \*.schema.json).
- **Config**: Do not modify `package.json`/`tsconfig.json` unless requested.

## Documentation

- **New or updated packages**: Add or update `packages/<pkg>/README.md`, keep [docs/pages/Modules/Modules.md](docs/pages/Modules/Modules.md) updated with a link to `./<pkg>/README.md`, and update relevant concept/security/guide pages under `docs/pages/`.
- **Regenerate module docs & API reference**: Run `pnpm --dir docs run update:readme` and `pnpm --dir docs run update:typedoc` so `docs/pages/Modules/` and `docs/typedoc/` stay in sync.
- **Verify docs**: Run `pnpm --dir docs test` and `pnpm --dir docs run build` before finishing doc changes to catch broken links or MDX issues.

FORBIDDEN ITEMS:

- Do not use `npx`

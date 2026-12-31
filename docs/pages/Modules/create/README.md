---
sidebar_label: "@webda/create"
---
# create

<!-- webda-video:webda-create -->
[![Webda Create](https://i.ytimg.com/vi/8CSdhOP5fXE/hqdefault.jpg)](https://www.youtube.com/watch?v=8CSdhOP5fXE)
<!-- /webda-video -->

Create a [Webda](https://webda.io) v4 application, ready for coding agents.

```bash
npm create @webda my-app
pnpm create @webda my-app --store postgres --transports rest,graphql --yes
```

| Flag                       | Values                                         | Default                                 |
| -------------------------- | ---------------------------------------------- | --------------------------------------- |
| `--store`                  | `memory`, `file`, `sqlite`, `mongodb`, `postgres` | `memory`                             |
| `--transports`             | comma list of `rest`, `graphql`, `grpc`, `mcp` | `rest`                                  |
| `--sdk`                    | generate the frontend SDK (`@webda/sdk`)       | off                                     |
| `--namespace`              | application namespace                          | from the directory name                 |
| `--pm`                     | `pnpm`, `npm`, `yarn`                          | the package manager running the command |
| `--no-install`, `--no-git` | skip install / git init                        |                                         |
| `--yes`, `-y`              | accept defaults, never prompt                  |                                         |

With `npm`, the generated app also gets a `.npmrc` setting `legacy-peer-deps=true`: npm 10 (bundled with Node 22) crashes
on the optional peer dependencies of vitest/vite. It is safe to remove with npm >= 11.

With `pnpm`, it gets a `pnpm-workspace.yaml` allowing the install script of `esbuild`: pnpm >= 11 refuses to install
when a dependency has an install script it was not told about.

The generated app contains `AGENTS.md`, `CLAUDE.md` and skills in `.agents/skills/`.
In an existing v4 project, Claude Code users can install the same skills:

```text
/plugin marketplace add loopingz/webda.io
/plugin install webda@webda
```

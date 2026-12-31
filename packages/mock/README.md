# @webda/mock module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/mock)](https://www.npmjs.com/package/@webda/mock)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-mock -->
[![Webda Mock](https://i.ytimg.com/vi/yIR6VCHrleY/hqdefault.jpg)](https://www.youtube.com/watch?v=yIR6VCHrleY)
<!-- /webda-video -->

> Coherent mock-data generation for `@webda/models` classes — decorator-driven field population with deterministic seeding, multi-model graph support, and optional AI-generated text.

## When to use it

- You need realistic, consistent test fixtures for Webda models without writing manual factory functions.
- You want reproducible test data with `mode: "test"` (seed=0) and varied demo data with `mode: "demo"`.
- You need to populate an entire relational graph of models (e.g. Users + Orders + Posts) in one call.

## Install

```bash
pnpm add -D @webda/mock
```

## Configuration

`@webda/mock` is a pure library — no `webda.config.json` entry is required. Field hints are added via `@Mock.*` decorators from `@webda/models` (zero production cost — tree-shaken out).

| Option | Type | Default | Description |
|---|---|---|---|
| `count` | number | `1` | Number of instances to generate |
| `seed` | number | `0` (test) / `Date.now()` (dev) | RNG seed for reproducibility |
| `mode` | `"test"` \| `"dev"` \| `"demo"` \| `"load"` | `"test"` in Vitest | Controls seed default, AI usage, and session pool |
| `overrides` | `Partial<T>` | — | Force-set specific fields regardless of inference |
| `strict` | boolean | `false` | Throw instead of skip on unhinted, uninferable fields |
| `ai` | `AIProvider` | — | AI provider for `@Mock.ai` fields (e.g. `AnthropicProvider`) |

## Usage

```typescript
import { Mock } from "@webda/models";
import { generate, generateGraph } from "@webda/mock";

// Annotate your model fields, or their auto-accessors
class Post {
  @Mock.word title!: string;
  @Mock.lorem({ paragraphs: 1 }) body!: string;
  @Mock.pastDate() accessor publishedAt!: Date;
}

class User {
  @Mock.firstName firstName!: string;
  @Mock.email email!: string;
  @Mock.integer({ min: 18, max: 99 }) age!: number;
}

// Generate 5 deterministic posts (seed=42)
const posts = await generate(Post, { count: 5, seed: 42, mode: "test" });
// posts[0].title is always the same string across runs

// Generate a relational graph: 10 users and 50 posts
const graph = await generateGraph(
  { User: 10, Post: 50 },
  { models: [User, Post], seed: 1, mode: "dev" }
);
// graph.User → User[], graph.Post → Post[]

// Optional: AI-generated text fields (Anthropic)
import { AnthropicProvider } from "@webda/mock";

const ai = new AnthropicProvider({ apiKey: process.env.ANTHROPIC_API_KEY });

class Product {
  @Mock.word name!: string;
  @Mock.ai({ prompt: "One-sentence marketing tagline for a fictional product." })
  tagline!: string;
}

const products = await generate(Product, { count: 3, mode: "demo", ai });
```

### Relations and internal fields

```typescript fragment
class Order {
  // One existing Customer from the session pool (a new one when the pool has none)
  @Mock({ kind: "linkExisting", options: { model: Customer } }) customer!: ModelLink<Customer>;
  // Always a new Address
  @Mock({ kind: "linkNew", options: { model: () => Address } }) shipping!: ModelLink<Address>;
  // 1 to 5 distinct Products: pooled first, then new ones
  @Mock({ kind: "count", options: { min: 1, max: 5, model: Product } }) items!: ModelLinksSimpleArray<Product>;
}
```

`@Mock.linkExisting`, `@Mock.linkNew` and `@Mock.count(n)` work without `model` when the field already holds a
relation object (`ModelLink`, `ModelLinksSimpleArray`) that knows its target. Relation objects are set in place;
a `ModelRelated` field is left as is, since it is filled from the other side.

Fields starting with `_` (such as `_mfaAttempts`) are internal: they are only generated when they carry an explicit
`@Mock.*` decorator.

There is no `webda mock seed` command yet: call `generateGraph()` (or `MockService.seed()`) from a script, and
`parseSeedArgs()` from `@webda/mock/cli` to read `--Model N` style arguments.

## Modes

| Mode | Seed default | AI | Use case |
|------|-------------|-----|---------|
| `test` | `0` (deterministic) | Throws on `@Mock.ai` | Unit tests, snapshots |
| `dev` | `Date.now()` | Enabled if provider given | Local development seeding |
| `demo` | Logged | Enabled + preferred for text | Demo environments |
| `load` | Caller-supplied | Disabled | Load/performance testing |

## Reference

- API reference: [webda.io/typedoc/mock](https://webda.io/typedoc/mock/)
- Source: [`packages/mock`](https://github.com/loopingz/webda.io/tree/main/packages/mock)
- Related: [`@webda/models`](../models) for the `@Mock.*` decorator definitions; [`@webda/test`](../test) for the `WebdaTest` harness where mock data is typically used; [`@webda/fs`](../fs) for `FileStore` to persist generated data locally.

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

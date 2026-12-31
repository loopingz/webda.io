# @webda/bench module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/bench)](https://www.npmjs.com/package/@webda/bench)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

[![npm](https://img.shields.io/npm/v/@webda/bench)](https://www.npmjs.com/package/@webda/bench)

Benchmark framework for the Webda abstractions. One suite per abstraction, shared by every backend:

| Suite      | Function      | Abstraction     | Scenarios                                                                                                                                                        |
| ---------- | ------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store.*`  | `benchStore`  | `Store`         | get, exists, update, patch, setAttribute, incrementAttribute, upsert, queries (eq, range, IN, ORDER BY), create, delete, contention, paginate, iterate, bulk ops |
| `queue.*`  | `benchQueue`  | `Queue`         | send, raw drain, `consume()` per `maxConsumers` × `workerParallelism`, open-loop end-to-end latency, redelivery                                                  |
| `pubsub.*` | `benchPubSub` | `PubSubService` | publish, open-loop end-to-end latency, end-to-end throughput, fan-out, payload sizes                                                                             |

Stores are benchmarked through the `Repository` API, the path applications use.

```mermaid
flowchart LR
  H["*.bench.ts in a backend package<br/>(harness only)"] --> S["benchStore / benchQueue / benchPubSub"]
  S --> R["BenchmarkRunner<br/>closed loop · open loop · custom"]
  R --> J["bench-results/&lt;suite&gt;-&lt;backend&gt;.json"]
  J --> C["webda-bench report / compare"]
```

## Run

```bash
pnpm run bench                                   # every package, sequentially (repository root)
pnpm --filter @webda/fs run bench                # one package
WEBDA_BENCH_PROFILE=full pnpm run bench          # smoke | quick (default) | full
WEBDA_BENCH_FILTER="store.get,queue.*" pnpm run bench
pnpm run bench:report                            # merge every bench-results folder into one table
```

Results are written to `<package>/bench-results/<suite>-<backend>.json` (`WEBDA_BENCH_OUTPUT` to change the folder).

| Profile | Use                      | Dataset | Concurrency | Ops per scenario |
| ------- | ------------------------ | ------- | ----------- | ---------------- |
| `smoke` | unit tests of the suites | 50      | 1, 4        | 20               |
| `quick` | pull requests (default)  | 1,000   | 1, 10       | 1,000            |
| `full`  | nightly / manual         | 10,000  | 1, 10, 50   | 10,000           |

## Add a backend

Benchmarks are regular vitest files named `*.bench.ts`, so they reuse the Webda test harness (`WebdaApplicationTest`,
`addService`). The package only provides a harness: how to create its service.

```ts fragment
// packages/<backend>/src/<service>.bench.ts
import { suite, test } from "@webda/test";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { benchStore, useServiceType } from "@webda/bench";
import type { MyStore } from "./mystore.service.js";

@suite
class MyStoreBench extends WebdaApplicationTest {
  getTestConfiguration() {
    return { parameters: { ignoreBeans: true }, services: {} };
  }

  @test
  async store() {
    await benchStore({
      backend: "MyStore",
      // The class registered by the application: it has the configuration factory (defaults, unit conversions)
      createStore: (name, models) =>
        this.addService(useServiceType<MyStore>("Webda/MyStore"), { models /* connection... */ } as any, name),
      clean: store => store.__clean(), // optional, faster than deleting the documents one by one
      capabilities: { orderBy: true, bulk: true }, // optional, skip unsupported scenarios
      emulated: false // true for localstack / GCP emulators
    });
  }
}
```

Then in the package:

- `vitest.bench.config.ts`:
  ```ts
  import { defineConfig } from "vitest/config";
  import { benchVitestOptions } from "@webda/bench/lib/vitest.js";
  export default defineConfig({ test: benchVitestOptions() });
  ```
- `package.json`: `"bench": "vitest run --config vitest.bench.config.ts"` and both `"@webda/bench": "workspace:*"` and `"@webda/test": "workspace:*"` (needed for `@suite`/`@test`) in
  `devDependencies`
- `tsconfig.json`: add `"src/**/*.bench.ts"` to `exclude`, so bench files are not compiled into `lib`

Harness options:

| Harness              | Option              | Purpose                                                                         |
| -------------------- | ------------------- | ------------------------------------------------------------------------------- |
| `StoreBenchHarness`  | `clean`             | empty the store before/after the suite                                          |
|                      | `capabilities`      | `orderBy`, `bulk`, `atomic`: skip unsupported scenarios                         |
| `QueueBenchHarness`  | `purge`             | empty the queue between scenarios (defaults to `__clean`)                       |
|                      | `inconsistentSize`  | `size()` is approximate (SQS, GCP): size checks skipped                         |
|                      | `redeliveryDelayMs` | delay before an unacknowledged message is delivered again: enables redelivery   |
|                      | `rawReceive`        | `false` for queues delivering only through `consume()` (GCPQueue consumer mode) |
| `PubSubBenchHarness` | `maxPayloadBytes`   | skip bigger payloads (e.g. 7900 for Postgres `NOTIFY`)                          |
|                      | `maxSubscribers`    | skip bigger fan-outs                                                            |
| all                  | `emulated`          | results come from an emulator: regression tracking only                         |

## Application benchmark: blog-system

`sample-apps/blog-system/bench/` measures a whole Webda application: requests go through the Router (routing,
operation resolution, validation, `canAct` / `getPermissionQuery`, audit, store), without the network.

| Scenario                       | What                                                                                                                                                        |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `blog.domain.<op>`             | each operation alone: feed, readPost, tagPage, profile, comment, draft, publish, follow                                                                     |
| `blog.domain.mix`              | weighted mix (35% feed, 30% post pages, 10% tags, 5% profiles, 10% comments, 5% drafts, 3% publish, 2% follow), with and without the AuditService           |
| `blog.login`                   | password check of `User.login`                                                                                                                              |
| `blog.http.<transport>.<read>` | get a post and the feed over REST and GraphQL, through a real HTTP server (keep-alive)                                                                      |
| `blog.coldboot.<phase>`        | boot in fresh Node processes like `webda serve` / serverless entrypoints: node start, framework import, application load, Core init, first and warm request |
| `blog.boot`                    | load the application, create and initialize the Core (warm, in process)                                                                                     |

The blog is seeded deterministically (`smoke`: 30 posts, `quick`: 1,000 posts, `full`: 10,000 posts) in the store
selected by `WEBDA_BENCH_BLOG_STORE` (`memory`, `fs`, `postgres`, `mongodb`); the store modules not under test are not
loaded, so the application boots as it would be shipped.

`blog.coldboot.init` is also split in `blog.coldboot.resolve` (create and resolve the services) and
`blog.coldboot.servicesInit` (their `init()`, the slowest services are in its checks). Every phase is measured twice:
plain `node`, and with `compileCache=true`, the Node compile cache the `webda` launcher enables. To profile one boot:
`node bench/coldboot-child.mjs` prints the phases and the init time of each service.

```bash
pnpm --filter @webda/sample-blog-system run bench
```

## Measurement

- **Closed loop**: N workers each waiting for its operation. Measures throughput.
- **Open loop**: operations start at a fixed rate whatever the previous ones did, latency is measured from the
  _scheduled_ start: a slow backend cannot hide its queueing delay (no coordinated omission). Used for end-to-end
  latency.
- **Custom**: the scenario measures itself (drains, fan-out deliveries).

Latencies are recorded in native histograms (`perf_hooks.createHistogram`); each result also holds CPU, memory, event
loop delay, the delta of the Webda metrics of the service under test, and correctness checks (lost / duplicated
messages, final counter of the contention scenario...). A result with more than 1% errors or a failed check is flagged
`unstable` and excluded from regression comparisons.

## Compare runs

```bash
webda-bench report <paths...> [--markdown file] [--summary] [--github-benchmark prefix]
webda-bench compare <baseline> <current> [--threshold 1.5] [--fail]
```

`--github-benchmark` writes the `customBiggerIsBetter` (throughput) and `customSmallerIsBetter` (p99) files of
[github-action-benchmark](https://github.com/benchmark-action/github-action-benchmark).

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

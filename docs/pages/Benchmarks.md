# Benchmarks

<!-- webda-video:webda-bench -->

[![Webda Bench](https://i.ytimg.com/vi/P4Vz8x2YzDk/hqdefault.jpg)](https://www.youtube.com/watch?v=P4Vz8x2YzDk)
<!-- /webda-video -->

`@webda/bench` measures the Webda abstractions with one suite per abstraction, shared by every implementation:

| Suite      | Abstraction     | Measures                                                                                      |
| ---------- | --------------- | --------------------------------------------------------------------------------------------- |
| `store.*`  | `Store`         | CRUD, atomic operations, queries, pagination, bulk operations, concurrent updates             |
| `queue.*`  | `Queue`         | send, drain, `consume()` workers, end-to-end latency, redelivery of failed messages           |
| `pubsub.*` | `PubSubService` | publish, end-to-end latency and throughput, fan-out to several subscribers, payload sizes     |
| `blog.*`   | an application  | the blog-system sample: each request, a realistic mix, login, boot, REST vs GraphQL over HTTP |

Every built-in backend has a benchmark: Memory, File, PostgreSQL, MongoDB, AMQP, DynamoDB / SQS (LocalStack) and
Firestore / Pub/Sub (emulators). The [Benchmarks workflow](https://github.com/loopingz/webda.io/actions/workflows/bench.yml)
runs them every night and on pull requests labelled `benchmark`; the history is kept on the `benchmarks` branch.

import ReferenceDiagram from "@site/src/components/ReferenceDiagram";

<ReferenceDiagram id="benchmark-pipeline" />

## Benchmark your own service

The suites only need to know how to create your service, so a custom `Store`, `Queue` or `PubSubService` can be
measured exactly like the built-in ones. Benchmarks are vitest files named `*.bench.ts`:

```typescript title="src/mystore.bench.ts"
import { suite, test } from "@webda/test";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { benchStore, useServiceType } from "@webda/bench";

@suite
class MyStoreBench extends WebdaApplicationTest {
  getTestConfiguration() {
    return { parameters: { ignoreBeans: true }, services: {} };
  }

  @test
  async store() {
    await benchStore({
      backend: "MyStore",
      // The class registered by the application: it applies the parameters defaults
      createStore: (name, models) => this.addService(useServiceType("MyApp/MyStore"), { models }, name),
      // Optional: skip what your store does not support
      capabilities: { orderBy: false }
    });
  }
}
```

```typescript title="vitest.bench.config.ts"
import { defineConfig } from "vitest/config";
import { benchVitestOptions } from "@webda/bench/lib/vitest.js";

export default defineConfig({ test: benchVitestOptions() });
```

Install `@webda/bench` and `@webda/test` (for `@suite` / `@test`) as `devDependencies`, then run:

```bash
pnpm exec vitest run --config vitest.bench.config.ts
WEBDA_BENCH_PROFILE=full pnpm exec vitest run --config vitest.bench.config.ts   # smoke | quick (default) | full
WEBDA_BENCH_FILTER="store.get,store.query.*" pnpm exec vitest run --config vitest.bench.config.ts
```

Each scenario prints a table and writes `bench-results/<suite>-<backend>.json`: throughput, latency percentiles,
CPU, memory, event loop delay, the Webda metrics of the service and correctness checks (lost or duplicated messages,
final value of concurrent increments...). A result with errors or a failed check is flagged `unstable`.

## Compare two runs

```bash
pnpm exec webda-bench report bench-results --markdown report.md
pnpm exec webda-bench compare baseline/bench-results bench-results --threshold 1.5 --fail
```

`compare` flags a scenario whose throughput is divided, or p99 latency multiplied, by more than the threshold.

## Reading the numbers

- **Closed-loop** scenarios (`concurrency=N`) give the throughput: N workers each wait for their operation.
- **Open-loop** scenarios (`ratePerSec=N`) give the latency under a steady load: operations start on schedule, so a
  slow backend cannot hide its queueing delay.
- Results flagged `emulated` come from LocalStack or the Google Cloud emulators: use them to spot regressions, not to
  compare with the real services.

## Cold-Start Benchmarks (`BootCache`)

Running `webda config boot-cache` before deployment writes `.webda/boot-cache.json` with the merged configuration,
module graph, and the set of active moddas actually referenced by your services. At startup, `UnpackedApplication`
validates the SHA-256 fingerprint of all input manifests and skips module discovery and dynamic imports for unused
moddas (disable with `WEBDA_NO_BOOT_CACHE=1`). Combining `BootCache` with Node's V8 bytecode cache
(`NODE_COMPILE_CACHE`, enabled automatically by the `webda` CLI launcher) compounds the savings across both module
loading and framework import.

Measured on `sample-apps/blog-system` (24 services, full REST + GraphQL + auth + storage stack, `PUT /posts` first
request) across **N = 15 interleaved fresh Node.js processes** per configuration on **Apple M4 Max (16 cores, 128 GB
RAM, macOS arm64, Node.js v26.15.1)**:

### Unfiltered application (15 modules, 55 installed moddas -> 18 active)

| Configuration                      | `nodeStart` p50 | `import` p50 |              `load` p50 / p95 | `resolve` p50 | `servicesInit` p50 | `firstRequest` p50 |           **Total p50 / p95** |          RSS |
| ---------------------------------- | --------------: | -----------: | ----------------------------: | ------------: | -----------------: | -----------------: | ----------------------------: | -----------: |
| BootCache OFF, CompileCache OFF    |         18.0 ms |     192.2 ms |              275.7 / 279.0 ms |       70.2 ms |            84.1 ms |            14.1 ms |          **657.4 / 703.0 ms** |     218.6 MB |
| **BootCache ON**, CompileCache OFF |         18.1 ms |     192.2 ms | **195.9 / 197.5 ms** (-28.9%) |       69.4 ms |            92.3 ms |            13.9 ms | **582.0 / 588.0 ms** (-11.5%) | **208.5 MB** |
| BootCache OFF, CompileCache ON     |         18.1 ms |     177.9 ms |              252.2 / 261.8 ms |       70.4 ms |            84.1 ms |            13.4 ms |  **619.9 / 651.3 ms** (-5.7%) |     231.1 MB |
| **BootCache ON + CompileCache ON** |         18.0 ms |     175.6 ms | **181.6 / 183.1 ms** (-34.1%) |       70.2 ms |            95.1 ms |            13.6 ms | **551.8 / 602.2 ms** (-16.1%) |     218.9 MB |

### Filtered MemoryStore profile (13 modules, 50 installed moddas -> 18 active)

| Configuration                      | `import` p50 |              `load` p50 / p95 | `warmRequest` p50 |          **Total p50 / p95** |          RSS |
| ---------------------------------- | -----------: | ----------------------------: | ----------------: | ---------------------------: | -----------: |
| BootCache OFF, CompileCache OFF    |     193.3 ms |              227.9 / 245.1 ms |            1.6 ms |         **606.6 / 648.4 ms** |     210.8 MB |
| **BootCache ON**, CompileCache OFF |     197.6 ms | **199.7 / 208.2 ms** (-12.4%) |            1.6 ms | **587.6 / 641.3 ms** (-3.1%) | **208.5 MB** |
| BootCache OFF, CompileCache ON     |     179.5 ms |              210.8 / 237.4 ms |            1.6 ms | **586.7 / 638.7 ms** (-3.3%) |     221.7 MB |
| **BootCache ON + CompileCache ON** |     177.8 ms | **183.9 / 200.7 ms** (-19.3%) |            1.6 ms | **551.4 / 601.3 ms** (-9.1%) |     219.0 MB |

- `BootCache` cuts `app.load()` by **28.9%** (and saves **10.1 MB RSS**) when unused storage/cloud modules are
  installed, and scales further as more optional `@webda/*` packages sit in `node_modules`.
- Together with `NODE_COMPILE_CACHE`, total end-to-end cold start drops by **105.6 ms (-16.1%)** while keeping warm
  request latency at **1.5–1.6 ms**.
- Reproduce locally on the sample app:

```bash
pnpm --dir sample-apps/blog-system exec webda config boot-cache
WEBDA_NO_BOOT_CACHE=1 node sample-apps/blog-system/bench/coldboot-child.mjs
node sample-apps/blog-system/bench/coldboot-child.mjs
```

## Cross-Framework HTTP & Validation Benchmarks

To quantify the exact cost of Webda's full operation/security pipeline relative to minimal HTTP routers and DI
frameworks, we benchmarked six servers in isolated Node.js processes on the same hardware (**Apple M4 Max 16-core,
128 GB RAM, macOS arm64, Node.js v26.15.1**):

- **Workloads**:
  1. `GET /ping` returning `{"ok":true}` over HTTP/1.1 keep-alive (`autocannon@9.0.0`, 64 concurrent connections,
     2 s warmup + 8 s measured, 0 non-2xx / errors).
  2. `POST /items` parsing and schema-validating `{"title":"Widget","price":19.99,"tags":["hardware","sale"]}`
     (constraints: `title` 1–120 chars, `price >= 0`, `tags` string array up to 10 items, `additionalProperties: false`,
     verified to return `200` on valid input and `400` on invalid input on every server).
  3. **Cold start**: process spawn to first HTTP `200` on `GET /ping` (median and p95 over N = 15 fresh processes,
     `NODE_COMPILE_CACHE` disabled).

| Framework                                       | Version                        | Cold Start p50 / p95 | `GET /ping` req/s (p50 / p99) | Validated `POST /items` req/s (p50 / p99) | Steady-State RSS |
| ----------------------------------------------- | ------------------------------ | -------------------: | ----------------------------: | ----------------------------------------: | ---------------: |
| **Node.js `http` + AJV** (baseline)             | Node v26.15.1 / `ajv@8.21.0`   |       78.5 / 82.3 ms |  101,640 req/s (&lt;1 / 1 ms) |               81,488 req/s (&lt;1 / 1 ms) |         103.7 MB |
| **Fastify** (built-in AJV)                      | `fastify@5.12.10`              |     107.8 / 109.7 ms |  110,528 req/s (&lt;1 / 1 ms) |               78,464 req/s (&lt;1 / 1 ms) |         109.1 MB |
| **Hono** (Node adapter + Zod)                   | `hono@5.0.8` / `zod@4.6.7`     |       81.2 / 83.2 ms |   98,480 req/s (&lt;1 / 1 ms) |               65,918 req/s (&lt;1 / 1 ms) |         124.7 MB |
| **Express** (+ AJV)                             | `express@5.3.0` / `ajv@8.21.0` |      98.7 / 102.2 ms |       61,128 req/s (1 / 2 ms) |                   47,348 req/s (1 / 2 ms) |         132.8 MB |
| **NestJS** (Fastify adapter + AJV)              | `@nestjs/core@12.8.0`          |     221.6 / 229.3 ms |   84,728 req/s (&lt;1 / 1 ms) |               61,252 req/s (&lt;1 / 2 ms) |         239.0 MB |
| **Webda v4** (`Core` + `Router` + `@Operation`) | `@webda/core@4.0.0-rc.2`       |     326.5 / 342.3 ms |       34,332 req/s (1 / 3 ms) |                   18,884 req/s (3 / 6 ms) |         330.0 MB |

### Interpreting the trade-offs

- **Raw routers win microbenchmarks**: Fastify, Hono, and bare NestJS (with no auth, sessions, crypto key ring, or
  security filters configured) deliver **2.5–3.2x** higher raw `GET /ping` throughput and **3.2–4.2x** higher validated
  `POST` throughput with smaller cold start and RSS footprints.
- **What Webda's per-request budget includes**: Every Webda request passes through `AsyncLocalStorage` context
  isolation, request/CORS filters, hardened security headers, `CookieSessionManager`, initialized `CryptoService` keys,
  Prometheus metrics, and — on `@Operation` endpoints — schema validation, input sanitization, permission evaluation,
  dry-run support, and audit hooks shared across REST, GraphQL, gRPC, MCP, and CLI.
- **Practical headroom**: Even with the entire security and multi-transport pipeline enabled by default, a single
  Node.js Webda v4 process sustains **34.3k req/s** (p99 **3 ms**) on JSON routes and **18.9k req/s** (p99 **6 ms**) on
  validated `@Operation` writes — well above the saturation point of typical database-backed APIs.

---
sidebar_position: 1.5
---

# Framework Comparisons

Webda.io is a **model-driven, cloud-native TypeScript backend framework**. Instead of asking you to assemble separate
libraries for routing, validation, ORM/persistence, GraphQL, gRPC, MCP, auth, queues, background jobs, and cloud
packaging, Webda treats your **domain models and operations as a single source of truth** and compiles them into
schemas, transports, SDKs, and deployable artifacts.

This page compares Webda v4 honestly against the most widely used Node.js/TypeScript and JVM backend frameworks so you
can decide when Webda is the right fit — and when another tool serves you better.

## At a Glance

| Dimension                            | **Webda v4**                                                                           | **NestJS**                                           | **AdonisJS**                   | **Fastify / Hono**                                           | **Encore.ts**            | **tRPC + Prisma/Drizzle**           | **Spring Boot**                              |
| ------------------------------------ | -------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------ | ------------------------------------------------------------ | ------------------------ | ----------------------------------- | -------------------------------------------- |
| **Core Paradigm**                    | Model-driven DDD + Operations                                                          | Modular DI + Controllers                             | MVC batteries-included         | High-speed HTTP router                                       | Infrastructure-from-code | End-to-end RPC + ORM                | Enterprise DI + Controllers                  |
| **Multi-Protocol from 1 Model**      | REST + GraphQL + gRPC + MCP + CLI built-in                                             | Manual per transport (extra modules/resolvers)       | REST-first (Inertia/Edge)      | HTTP/REST (plugins for others)                               | REST + internal RPC      | TypeScript RPC only                 | REST / GraphQL / gRPC (separate annotations) |
| **Persistence Abstraction**          | Unified Store/Repository + WebdaQL (SQL, Mongo, Dynamo, Firestore, Cosmos, Valkey, FS) | Bring your own (TypeORM / Prisma / Drizzle)          | Lucid ORM (SQL only)           | Bring your own                                               | Built-in PostgreSQL      | SQL / Mongo (via ORM)               | Spring Data (JPA, Mongo, Dynamo, etc.)       |
| **Built-in Auth & Security**         | Email/OAuth/MFA, OAuth 2.1, OIDC, IAM, Hawk, mTLS, Fail2Ban, Sealed E2E fields         | Passport.js / custom guards                          | Session / Access tokens / Ally | Community plugins                                            | Auth handler hook        | Bring your own (BetterAuth / Lucia) | Spring Security (deep, mature)               |
| **Compile-time Schema & Validation** | TypeScript 7.1 content mapper -> JSON Schema + typed accessors + WebdaQL typechecking  | `class-validator` / DTO duplication                  | VineJS validators              | JSON Schema / TypeBox / Zod                                  | Rust static parser       | Zod / Valibot                       | Bean Validation (`jakarta.validation`)       |
| **Deployers & Cloud Abstraction**    | OCI (no Docker), AWS Lambda/CFN, Azure, GCP, K8s/Knative                               | None (BYO Dockerfile/Terraform)                      | None (BYO)                     | None (BYO; Hono shines on Edge)                              | Encore Cloud / Terraform | None (BYO)                          | Cloud-native buildpacks / Spring Cloud       |
| **Ecosystem & Community Size**       | Small, focused monorepo                                                                | Very large                                           | Medium                         | Very large                                                   | Growing                  | Very large                          | Massive                                      |
| **Raw HTTP Req/s Overhead**          | ~34.3k `GET` / ~18.9k validated `POST` (full security & operation pipeline)            | ~84.7k `GET` / ~61.3k `POST` (Fastify adapter, bare) | Moderate-High                  | ~98.5k–110.5k `GET` / ~65.9k–78.5k `POST` (minimal overhead) | Very High (Rust runtime) | High                                | High (JVM throughput)                        |
| **Cold Boot Time**                   | ~327 ms minimal / ~552 ms full 24-service app (`BootCache` + compile cache)            | ~222 ms minimal (Fastify adapter)                    | Fast                           | ~81–108 ms Node (sub-10 ms on Edge)                          | Very Fast (Rust)         | Fast                                | Slow (fast with GraalVM AOT)                 |
| **License**                          | MIT                                                                                    | MIT                                                  | MIT                            | MIT                                                          | MPL-2.0 (runtime)        | MIT                                 | Apache-2.0                                   |

> Measured on Apple M4 Max (16-core, 128 GB RAM, Node.js v26.15.1, `autocannon`, 64 concurrent HTTP/1.1 keep-alive
> connections). See [Benchmarks](./Benchmarks.md#cross-framework-http--validation-benchmarks) for the full latency,
> memory, and `BootCache` breakdown and reproduction steps.

---

## Detailed Comparisons

### Webda vs. NestJS

**NestJS** is the de-facto enterprise TypeScript framework with a huge ecosystem, familiar Angular-style DI modules,
and extensive third-party integrations.

- **Where Webda wins**:
  - **Far less boilerplate**: In NestJS, exposing one entity over REST, GraphQL, OpenAPI, and validation typically means
    maintaining an ORM entity, create/update DTOs with `@ApiProperty()` + `class-validator` decorators, a controller, a
    GraphQL resolver, and guards. In Webda, a single model class with JSDoc constraints generates the JSON Schema,
    OpenAPI spec, REST routes, GraphQL types, gRPC `.proto`, MCP tools, and typed frontend SDK automatically.
  - **Unified security model**: Permissions (`canAct()`, `getPermissionQuery()`, `@Restrict`, `@serverOnly`, `@critical`)
    are enforced consistently across every transport — you cannot accidentally forget a guard on a GraphQL or MCP
    endpoint.
  - **Batteries-included security & persistence**: Full OAuth 2.1 server, OIDC workload trust, AWS-style IAM policies,
    Fail2Ban, encrypted config secrets, and swap-by-config stores ship as first-party, tested packages.
- **Where NestJS wins**:
  - **Ecosystem & hiring**: Thousands of community modules, Stack Overflow answers, and engineers already familiar with
    NestJS conventions.
  - **Standard TypeScript toolchain**: Works with standard `tsc` / SWC / Vite without a custom compiler step.

### Webda vs. Fastify & Hono

**Fastify** and **Hono** are lean, ultra-fast HTTP frameworks designed for minimal abstraction and maximum control.

- **Where Webda wins**:
  - **Complete application architecture**: Fastify and Hono intentionally stop at HTTP routing and middleware. Building a
    full product still requires wiring persistence, authentication, authorization, sessions, queues, cron jobs, secret
    encryption, multi-replica revocation, and client SDK generation. Webda provides all of those as cohesive, audited
    modules.
  - **Multi-transport**: If your backend must serve browsers (REST/GraphQL), internal services (gRPC), and AI agents
    (MCP) from the same authorization rules, Webda does this out of the box.
- **Where Fastify / Hono win**:
  - **Raw HTTP latency, tiny footprint, and edge runtimes**: Hono runs on Cloudflare Workers, Deno, Bun, and browsers
    with sub-millisecond cold starts. Fastify achieves top-tier Node.js req/s when you want a thin proxy, webhook
    gateway, or bespoke microservice.

### Webda vs. AdonisJS

**AdonisJS** is a polished, batteries-included TypeScript MVC framework inspired by Laravel and Rails.

- **Where Webda wins**:
  - **Cloud-native & NoSQL + SQL portability**: AdonisJS's Lucid ORM is SQL-only. Webda abstracts PostgreSQL, SQLite,
    MongoDB, DynamoDB, Firestore, Cosmos DB, and Valkey behind one Repository + WebdaQL interface, and adds durable
    workflows, CloudEvents, OAuth 2.1, and built-in deployers (Lambda, OCI, Knative/Kubernetes).
  - **API-first & multi-protocol**: Built for REST, GraphQL, gRPC, MCP, and offline-first sync rather than server-rendered
    MVC views.
- **Where AdonisJS wins**:
  - **Full-stack web apps with SQL + SSR**: First-class Inertia.js / Edge templates, polished SQL migrations/seeders,
    and an ergonomic, well-known Rails/Laravel developer experience.

### Webda vs. Encore.ts

**Encore.ts** pioneered infrastructure-from-code in TypeScript, using a Rust runtime and static analyzer to provision
databases, Pub/Sub, and cron jobs automatically.

- **Where Webda wins**:
  - **Pure Node.js / TypeScript & open deployment**: Webda requires no proprietary Rust runtime or platform lock-in. It
    deploys anywhere standard Node.js 24/26 runs — bare metal, Docker/OCI, Kubernetes, AWS Lambda, Azure, or GCP — using
    standard npm packages under the MIT license.
  - **Model-level authorization, multi-store, & MCP/GraphQL/gRPC**: Webda focuses on domain modeling, fine-grained
    row/field security, end-to-end sealed fields, and multi-protocol exposure.
- **Where Encore.ts wins**:
  - **Raw runtime throughput & zero-config cloud provisioning**: Encore's Rust HTTP/networking core is dramatically faster
    under high RPS, and Encore Cloud automates end-to-end cloud infrastructure provisioning with built-in distributed
    tracing dashboards.

### Webda vs. tRPC + Prisma / Drizzle

**tRPC + Prisma/Drizzle** is the dominant stack for full-stack TypeScript monorepos (especially Next.js apps).

- **Where Webda wins**:
  - **Public, polyglot, and AI-accessible APIs**: tRPC shines only when both client and server are TypeScript in the
    same repo. Webda generates OpenAPI 3, GraphQL SDL, gRPC `.proto` files, MCP tools for LLM agents, _and_ a typed
    TypeScript SDK (`@webda/sdk`) with offline sync (`@webda/offline`).
  - **Enterprise backend primitives**: Built-in OAuth 2.1 authorization server, mTLS, Fail2Ban, durable workflows,
    multi-cloud storage, and encrypted config management.
- **Where tRPC + Drizzle/Prisma win**:
  - **Complex relational SQL analytics**: Drizzle and Prisma offer deeply expressive raw SQL/join ergonomics and massive
    TypeScript community momentum for single-repo full-stack apps.

### Webda vs. LoopBack 4 & FeathersJS

**LoopBack 4** and **FeathersJS** share Webda's model-driven, multi-database heritage.

- **Where Webda wins**:
  - **Modern TypeScript 7.1 & ESM architecture**: LoopBack 4 and FeathersJS carry heavy legacy decorator/CommonJS
    ergonomics. Webda v4 compiles clean domain classes directly with TypeScript 7.1 content mappers, runs strictly on
    modern ESM Node 24/26, and adds modern protocols (MCP, gRPC, GraphQL), OAuth 2.1, OIDC, IAM, and cloud deployers.
- **Where FeathersJS wins**:
  - **Simple real-time WebSocket CRUD** with very low conceptual overhead for small apps.

### Webda vs. Spring Boot (Java / Kotlin)

Webda originally drew architectural inspiration from Spring's Dependency Injection and `ApplicationContext` philosophy,
bringing that structure to TypeScript and serverless/cloud-native Node.js.

- **Where Webda wins**:
  - **Unified TypeScript stack** (share types/SDK directly with frontends), dramatically smaller memory footprint than
    a standard JVM, automatic multi-protocol exposure from domain models, and built-in serverless/OCI packaging.
- **Where Spring Boot wins**:
  - **Decades of battle-tested enterprise maturity**, massive JVM observability/database/messaging ecosystem, and
    multi-threaded CPU-bound compute scalability.

---

## When Should You Choose Webda?

Choose **Webda** when:

- You are building a **domain-rich TypeScript backend** and want one model definition to power REST, GraphQL, gRPC,
  MCP, validation, permissions, and frontend SDKs.
- You want **strong security defaults out of the box** (deny-by-default permissions, OAuth 2.1, OIDC, IAM, mTLS,
  encrypted config secrets, Fail2Ban, E2E sealed fields) instead of stitching 10 security packages together.
- You want **cloud and database portability** — develop locally with `MemoryStore`/`SQLiteStore`, deploy to PostgreSQL,
  MongoDB, DynamoDB, Firestore, or Cosmos DB on Kubernetes, Knative, or AWS Lambda without rewriting business logic.

Consider **another framework** when:

- You need a sub-5ms edge worker on Cloudflare Workers / Deno Deploy (**Hono**).
- You need raw HTTP proxy throughput with zero abstraction (**Fastify**).
- You only need private RPC inside a Next.js monorepo with heavy ad-hoc SQL reporting (**tRPC + Drizzle**).
- Your organization requires a large pool of pre-trained framework specialists (**NestJS** or **Spring Boot**).

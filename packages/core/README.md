# @webda/core module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/core)](https://www.npmjs.com/package/@webda/core)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-core -->
[![Webda Core](https://i.ytimg.com/vi/xNaS_a7BxiI/hqdefault.jpg)](https://www.youtube.com/watch?v=xNaS_a7BxiI)
<!-- /webda-video -->

The runtime engine of the [webda.io](https://webda.io) framework. It manages the full lifecycle of a Webda application: loading configuration, instantiating services, routing HTTP requests, managing sessions, and providing cross-cutting concerns like logging, metrics, and caching.

## Architecture

![Architecture](https://excalidraw.com/#json=ZknRJYOBPPNyJpoI-Ua_a,iPuhkC-OplOnesHiMJaY9A)

The framework is organized into six layers:

### Application Layer

Responsible for discovering modules, loading configuration, and bootstrapping the runtime.

- **Application** -- Scans the project, parses `webda.config.json`, discovers installed Moddas (service types) and Models, and caches everything for fast startup.
- **UnpackedApplication** -- Development-oriented variant that auto-discovers `webda.module.json` files and creates default services (Router, Registry, CryptoService, SessionManager) when missing.
- **Configuration** -- Defines the `UnpackedConfiguration` schema (version 4) with service definitions, global parameters, and application settings.
- **Runner** -- Orchestrates startup: creates Core from Application, initializes all services, and registers SIGINT and SIGTERM for graceful shutdown.
- **Application Hooks** -- `useApplication()`, `useModel()`, `useModelId()`, `useParameters()` for accessing application state from anywhere in the call stack.

### Core Runtime

The central orchestrator that manages the service lifecycle and dependency graph.

- **Core** -- Creates and initializes services with dependency tracking, maps Models to Stores and BinaryServices, manages the operation registry. Lifecycle: `initial` -> `resolving` -> `resolved` -> `initializing` -> `ready` -> `stopping` -> `stopped` (plus `reinitializing`).
- **InstanceStorage** -- `AsyncLocalStorage`-based context that holds the current Core, Application, Router, and request context. Enables the hooks pattern without passing references through every function call.
- **Core Hooks** -- `useCore()`, `useService()`, `useDynamicService()`, `useModelStore()`, `useModelRepository()`, `getMachineId()`.
- **Events** -- Async event system with lifecycle events: `Webda.Init.Services`, `Webda.Request`, `Webda.Result`, `Webda.404`, `Webda.OperationSuccess`, `Webda.Configuration.Applied`, etc.
- **Errors** -- Typed HTTP errors: `Unauthorized` (401), `Forbidden` (403), `NotFound` (404), `BadRequest` (400), `Conflict` (409), `TooManyRequests` (429), `Redirect` (302), and more.

### Services Layer

All application logic lives in services. Every service extends `Service` which provides logging, metrics, dependency injection, and event emission.

- **Service** -- Base class for all application services. Provides `@Inject` decorator for DI, `@Operation` for operations (REST, GraphQL, gRPC, MCP) and `@Route` for raw HTTP endpoints, logger per instance, metrics support, and lifecycle hooks, called in this order: `resolve()`, `init()`, `stop()`.
- **ServiceParameters** -- Base configuration class with change watching support. Services declare their config shape by extending this class.
- **CryptoService** -- Encryption, JWT signing/verification, key management with rotation support. Pluggable encrypters for [configuration secrets](https://webda.io/docs/Security/ConfigurationSecrets) (`crypt:<encrypter>:<data>` values, `SecretString`, `webda config encrypt`).
- **BinaryService** -- Abstract file/binary storage with metadata, integrity challenges, and model-attribute mapping.
- **ConfigurationService** -- Dynamic configuration with hot-reload from external sources (files, Kubernetes ConfigMaps, other services).

### Data Layer

Persistent storage abstraction with query support.

- **Store** -- Abstract storage with CRUD, query (via WebdaQL), conditional updates, and event emission (`Created`, `Updated`, `Deleted`). Automatically maps to Models via scoring.
- **MemoryStore** -- In-memory implementation with optional file persistence. Used as the default Registry.
- **Registry** -- Key-value store for framework internals (crypto keys, service state). Backed by any Store implementation.

### HTTP / Request Layer

Handles incoming HTTP requests and manages user sessions.

- **Router** -- Routes HTTP requests to service methods, manages OpenAPI spec generation, request/CORS filters, and model REST endpoints.
- **OperationContext** -- Typed request/response context with generic `<Input, Parameters, Output>`. Provides session access, parameter parsing, header management, and streaming.
- **SessionManager** -- Abstract session load/save. Default implementation uses JWT tokens in secure cookies with optional backend storage.

### Cross-Cutting Concerns

Shared infrastructure available to all services.

- **Logger** -- Structured logging with per-service context. Backed by `@webda/workout`.
- **Metrics** -- Prometheus integration via `prom-client`. `useMetric()` creates Counters, Gauges, and Histograms with automatic service labels.
- **Cache** -- Decorator-based caching at four scopes: `@ProcessCache()` (global), `@InstanceCache()` (per Core), `@SessionCache()` (per session, carried by a session kept on the server), `@ContextCache()` (per request).
- **Queue** -- Message queue consumer pattern with configurable parallelism, retry backoff, and metrics. Extend for SQS, AMQP, etc. See [Queues and poison messages](https://webda.io/docs/Modules/core/Queues).
- **Models** -- Model registry with built-in types: `CoreModel`, `User`, `Ident`, `OwnerModel`, `RoleModel`, `RegistryEntry`.
- **Execution Context** -- `AsyncLocalStorage`-based context for `useContext()`, `useCurrentUser()`, `runAsSystem()`, `runWithContext()`.

## Request Flow

```
HTTP Request
    |
    v
HttpContext (parse headers, cookies, body)
    |
    v
OperationContext / WebContext (typed I/O)
    |
    v
SessionManager.load() (JWT from cookie)
    |
    v
Router.execute() (match route, run filters)
    |
    v
Service method (business logic)
    |
    v
SessionManager.save() (persist if dirty)
    |
    v
HTTP Response
```

## Hooks API

The hooks pattern provides access to framework singletons from any point in the call stack, powered by `AsyncLocalStorage`:

| Hook | Returns | Use case |
|------|---------|----------|
| `useCore()` | `Core` | Access the runtime engine |
| `useApplication()` | `Application` | Access project metadata and configuration |
| `useService(name)` | Typed service | Get a named service (`"Registry"`, `"CryptoService"`, etc.) |
| `useDynamicService(name)` | `Service` | Get a service by arbitrary name |
| `useModel(name)` | `ModelDefinition` | Get a model class with metadata |
| `useModelId(object)` | `string` | Get the model identifier for an instance |
| `useModelStore(name)` | `IStore` | Get the store that serves a model |
| `useModelRepository(name)` | `Repository` | Get the repository for a model |
| `useContext()` | `Context` | Get the current request context |
| `useCurrentUser()` | `User` | Get the authenticated user |
| `useCurrentUserId()` | `string` | Get the user ID or `"system"` |
| `useLogger(class)` | `Logger` | Get a logger with class context |
| `useMetric(type, config)` | Counter/Gauge/Histogram | Create a prometheus metric |
| `useParameters()` | `Configuration["parameters"]` | Get global configuration parameters |
| `getMachineId()` | `string` | Get a stable machine identifier |

## Dependency Injection

Services declare dependencies with the `@Inject` decorator:

```typescript fragment
import { Service, Inject } from "@webda/core";

class MyService extends Service {
  // Inject by service name
  @Inject("CryptoService")
  crypto: CryptoService;

  // Inject from a parameter value
  @Inject("params:mailer", "Mailer")
  mailer: Mailer;

  // Optional injection: undefined when the application has no such service
  @Inject("NotificationService", undefined, true)
  notifications?: Service;
}
```

## Configuration

Applications are configured via `webda.config.json` (version 4):

```json
{
  "version": 4,
  "parameters": {
    "routePrefix": "/api",
    "metrics": { "prefix": "myapp_" }
  },
  "services": {
    "MyStore": {
      "type": "MemoryStore",
      "models": ["MyApp/MyModel"]
    },
    "MyService": {
      "type": "MyApp/MyService",
      "mailer": "Mailer"
    }
  }
}
```

### Template variables

`replaceVariables(value, replacements)` and `templateVariables(value, replacements)` substitute
`${path.to.property}` using own properties of the replacement data. `templateVariables` also adds
the application project information and `now`. Prefix a placeholder with a backslash to keep it literal.

Templates support the string transforms `.toUpperCase()`, `.toLowerCase()`, `.trim()`, `.trimStart()`,
and `.trimEnd()`. Other JavaScript expressions, arbitrary function calls, and prototype traversal
are rejected. Compute other values in application code and pass them as replacements.
Backticks and backslashes outside placeholders are ordinary text.

## Events

Services emit typed async events. Subscribe with `on()`:

```typescript fragment
// Core lifecycle events
useCoreEvents("Webda.Init.Services", () => { /* framework services ready */ });
useCoreEvents("Webda.Request", ({ context }) => { /* new request */ });

// Repository events
useRepository(MyModel).on("Created", ({ object }) => { /* model created */ });
useRepository(MyModel).on("Updated", ({ object }) => { /* model updated */ });
useRepository(MyModel).on("Deleted", ({ object_id }) => { /* model deleted */ });
```

## Error Handling

Throw typed HTTP errors from services:

```typescript
import { WebdaError } from "@webda/core";

throw new WebdaError.NotFound("User not found");
throw new WebdaError.Forbidden("Insufficient permissions");
throw new WebdaError.BadRequest("Invalid input", { field: "email" }); // message, then optional details
throw new WebdaError.Redirect("Moved", "https://example.com/new-location"); // message, then location
```

## Ecosystem

`@webda/core` is the foundation. The full framework includes:

| Package | Purpose |
|---------|---------|
| `@webda/models` | Model base classes, relations, repositories |
| `@webda/compiler` | TypeScript compiler with schema generation |
| `@webda/utils` | Utilities (debounce, state machines) and shared TypeScript utility types |
| `@webda/workout` | Logging infrastructure |
| `@webda/test` | Multi-framework test decorators (vitest, jest, mocha, bun) |
| `@webda/ql` | WebdaQL query language |
| `@webda/cloudevents` | CloudEvents filtering |
| `@webda/cache` | Caching decorators |
| `@webda/serialize` | Serialization framework |
| `@webda/content-mapper` | JSON Schema generator |

## Deep-dive sub-pages

- [Architecture](../../docs/pages/Modules/core/Architecture.md) — 6-layer overview with diagram
- [Service Lifecycle](../../docs/pages/Modules/core/Lifecycle.md) — resolve → init → run → stop
- [Services](../../docs/pages/Modules/core/Services.md) — `Service`, `@Bean`, `@Inject`, `ServiceParameters`
- [Stores](../../docs/pages/Modules/core/Stores.md) — Store contract, query interface, events
- [Context](../../docs/pages/Modules/core/Context.md) — `WebContext`, sessions, request lifecycle
- [Routing](../../docs/pages/Modules/core/Routing.md) — `@Route`, `@Operation`, REST auto-generation
- [Events](../../docs/pages/Modules/core/Events.md) — `useCoreEvents`, repository events, model and service events
- [Errors](../../docs/pages/Modules/core/Errors.md) — WebdaError hierarchy and HTTP status mapping
- [Logging](../../docs/pages/Modules/core/Logging.md) — `useLog` + `@webda/workout` integration
- [CLI](../../docs/pages/Modules/core/CLI.md) — `webda` runtime commands
- [Audit log](../../docs/pages/Modules/core/Audit.md) — `AuditService`: who called which operation, on which object
- [Static files](../../docs/pages/Modules/core/StaticFiles.md) — `ResourceService`: serve a folder or a single-page application
- [Cluster](../../docs/pages/Modules/core/Cluster.md) — leader election for the work that runs once
- [Running in production](../../docs/pages/Deployments/Production.md) — checklist before a deployment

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

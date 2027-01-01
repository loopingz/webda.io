import type { JSONSchema7 } from "json-schema";
import type { OpenAPIV3 } from "openapi-types";
import { HttpMethodType } from "../contexts/httpcontext.js";
import { createMethodDecorator } from "@webda/decorators";
import { DeepPartial } from "@webda/utils";
import { IWebContext } from "../contexts/icontext.js";
import type { Repository } from "@webda/models";
import type { Service } from "../services/service.js";
import type { RouteAliasDefinition, RouteAliasMode } from "./router.service.js";

/**
 * Lowercase HTTP method key in an OpenAPI path item
 */
export type OpenAPIHttpMethod = "get" | "put" | "post" | "delete" | "options" | "head" | "patch" | "trace";

/**
 * Define overridable OpenAPI description
 */
export interface OpenAPIWebdaDefinition extends Omit<DeepPartial<OpenAPIV3.PathItemObject>, OpenAPIHttpMethod> {
  /**
   * Do not output for this specific Route
   *
   * It can still be output with --include-hidden, as it is needed to declare
   * the route in API Gateway or any other internal documentation
   */
  hidden?: boolean;
  /**
   * If defined will link to the model schema instead of a generic Object
   */
  model?: string;
  /**
   * Tags defined for all methods
   */
  tags?: string[];
  /**
   * Post
   */
  post?: OpenApiWebdaOperation;
  /**
   * Put
   */
  put?: OpenApiWebdaOperation;
  /**
   * Patch
   */
  patch?: OpenApiWebdaOperation;
  /**
   * Get
   */
  get?: OpenApiWebdaOperation;
  /**
   * Delete
   */
  delete?: OpenApiWebdaOperation;
  /**
   * Options
   */
  options?: OpenApiWebdaOperation;
  /**
   * Head
   */
  head?: OpenApiWebdaOperation;
  /**
   * Trace
   */
  trace?: OpenApiWebdaOperation;
}

/**
 * Bind a class method to an HTTP route at the service's base URL.
 *
 * **Prefer `@Operation`.** Operations plug into REST, GraphQL, and gRPC with
 * a single declaration and give you request/response schema generation for
 * free. `@Route` is the escape hatch for endpoints that don't fit the
 * operation model (static assets, JWKS, Accept-based content negotiation,
 * server-sent events, manual streaming, etc.) — anything where you need raw
 * access to `WebContext` and the operation abstraction would get in the way.
 *
 * Routes are read by `Router.discoverRoutes()` after service init and
 * registered on the router with the same semantics as a manual
 * `this.addRoute(...)` call. `route` is resolved relative to the service's
 * `url` parameter when it starts with `.` (`".", "./me", "./email/{email}"`).
 *
 * @param route - URL pattern, e.g. `"."`, `"./me"`, `"./{id}/children"`
 * @param methods - HTTP verb or list; defaults to `["GET"]`
 * @param openapi - OpenAPI `PathItemObject` fragment for this method
 *
 * @example
 * ```ts
 * class JwksService extends Service {
 *   // Raw route — JWKS content-type isn't a natural fit for @Operation
 *   ⁣@Route(".", ["GET"], { get: { operationId: "getJWKS" } })
 *   async serveJWKS(ctx: OperationContext) { … }
 * }
 * ```
 */
export const Route = createMethodDecorator(
  (
    _value: any,
    context: ClassMemberDecoratorContext,
    route: string,
    methods: HttpMethodType | HttpMethodType[] = ["GET"],
    openapi: OpenAPIWebdaDefinition = {}
  ) => {
    const routes = (context.metadata["webda.route"] ??= {}) as Record<
      string,
      { methods: HttpMethodType[]; executor: string | symbol; openapi: OpenAPIWebdaDefinition }[]
    >;
    routes[route] ??= [];
    routes[route].push({
      methods: Array.isArray(methods) ? methods : [methods],
      executor: context.name,
      openapi
    });
  }
);

/**
 * Operation object with optional schemas
 */
export interface OpenApiWebdaOperation extends DeepPartial<OpenAPIV3.OperationObject> {
  /**
   * Schemas
   */
  schemas?: {
    input?: JSONSchema7 | string;
    output?: JSONSchema7 | string;
  };
}

/**
 * Route Information default information
 */
export interface RouteInfo {
  /**
   * Model
   */
  model?: Repository;
  /**
   * HTTP Method to expose
   */
  methods: HttpMethodType[];
  /**
   * Executor name
   */
  executor: string;
  /**
   * Method name on the executor
   */
  _method?: string | Function;
  /**
   * OpenAPI definition
   */
  openapi?: OpenAPIWebdaDefinition;
  /**
   * URI Template parser
   */
  _uriTemplateParse?: { fromUri: (uri: string, options?: { strict: boolean }) => any; varNames: any };
  /**
   * Query parameters to extract
   */
  _queryParams?: { name: string; required: boolean }[];
  /**
   * Catch all parameter
   */
  _queryCatchAll?: string;
  /**
   * Hash
   */
  hash?: string;
  /**
   * Intend to override existing
   */
  override?: boolean;
}

/**
 * RequestFilter allows a service to control incoming requests.
 *
 * Services implementing this interface can accept or reject HTTP requests
 * based on authentication, authorization, or other criteria. If at least one
 * registered filter returns `true`, the request proceeds.
 *
 * The compiler detects this interface via the `@WebdaCapability` tag and
 * automatically registers implementing services with the Router during
 * framework initialization.
 *
 * @WebdaCapability request-filter
 *
 * @typeParam T - The context type, defaults to {@link IWebContext}
 *
 * @example
 * ```typescript
 * class ApiKeyFilter extends Service implements RequestFilter {
 *   async checkRequest(context: IWebContext, type: "AUTH"): Promise<boolean> {
 *     return context.getHttpContext().getHeader("x-api-key") === this.parameters.apiKey;
 *   }
 * }
 * ```
 */
export interface RequestFilter<T extends IWebContext = IWebContext> {
  /**
   * Check whether a request should be allowed through.
   *
   * Called for authentication/authorization checks on every incoming request.
   *
   * A filter that verified a credential the sender added on purpose (a signature, an API key) reports it with
   * `context.setExtension("explicitCredentials", true)`: the router then does not ask the request for an allowed
   * `Origin`, unless it also carries a cookie or a client certificate.
   *
   * @param context - The current request context
   * @param type - Always `"AUTH"` for request filters
   * @returns `true` to allow the request, `false` to reject it
   */
  checkRequest(context: T, type: "AUTH"): Promise<boolean>;
}

/**
 * CORSFilter allows a service to control Cross-Origin Resource Sharing requests.
 *
 * Similar to {@link RequestFilter} but specifically for CORS validation.
 * CORS filters apply in every mode, debug included: an origin is accepted when one of them accepts it.
 *
 * @WebdaCapability cors-filter
 *
 * @typeParam T - The context type, defaults to {@link IWebContext}
 *
 * @example
 * ```typescript
 * class OriginFilter extends Service implements CORSFilter {
 *   async checkRequest(context: IWebContext, type: "CORS"): Promise<boolean> {
 *     const origin = context.getHttpContext().getHeader("origin");
 *     return this.parameters.allowedOrigins.includes(origin);
 *   }
 * }
 * ```
 */
export interface CORSFilter<T extends IWebContext = IWebContext> {
  /**
   * `false` when the origins the filter accepts were not chosen by the developer of the application (the origins of
   * an API key, written by its owner): they get no `Access-Control-Allow-Credentials`, and a request of one of them
   * that carries a cookie or a client certificate is refused like any other cross-site request.
   *
   * @default true
   */
  readonly allowCredentials?: boolean;
  /**
   * Check whether a CORS request should be allowed.
   *
   * Called for cross-origin validation, in every mode, debug included.
   *
   * @param context - The current request context
   * @param type - Always `"CORS"` for CORS filters
   * @returns `true` to allow the request, `false` to reject it
   */
  checkRequest(context: T, type: "CORS"): Promise<boolean>;
}

/**
 * I router interface
 */
export interface IRouter {
  /**
   * Add to context information and executor based on the http context
   */
  exportOpenAPI(arg0: boolean): any;
  /**
   * Register model URL
   */
  registerModelUrl(arg0: any, prefix: string): unknown;
  /**
   * Register request filter
   */
  registerRequestFilter(filter: RequestFilter): void;
  /**
   * Register CORS filter
   */
  registerCORSFilter(filter: CORSFilter): void;
  /**
   * Execute operation
   */
  execute(context: IWebContext): Promise<void>;
  /**
   * Add a route alias dynamically
   */
  addAlias(url: string, def: string | RouteAliasDefinition): void;
  /**
   * Remove a route alias dynamically
   */
  removeAlias(url: string): void;
  /**
   * Return all registered route aliases
   */
  getAliases(): Record<string, RouteAliasDefinition>;
  /**
   * Resolve an incoming URL against route aliases
   */
  resolveAlias(
    ctx: IWebContext,
    method: HttpMethodType,
    url: string
  ): { alias: string; url: string; mode: RouteAliasMode; redirectCode?: number } | undefined;
  /**
   * Auto-discover services with request-filter and cors-filter capabilities
   */
  discoverFilters(services: Iterable<{ getCapabilities(): Record<string, any> }>): void;
  /**
   * Services with a `checkRequest()` that nothing calls
   */
  getIgnoredFilters(services: Iterable<Service>): Service[];
  /**
   * Auto-discover routes declared via `@Route` on each service and register them
   */
  discoverRoutes(services: Iterable<any>): void;
}

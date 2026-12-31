import { normalizeOpenAPI } from "./openapi-normalize.js";
// @ts-expect-error — untyped package (no @types/uri-templates)
import uriTemplates from "uri-templates";
import { HttpMethodType } from "../contexts/httpcontext.js";
import type { IRouter, RequestFilter, CORSFilter, RouteInfo, OpenAPIWebdaDefinition } from "./irest.js";

import { Parameters } from "../application/parameters.js";
import { mergeConfigurations } from "../application/configurationmerge.js";
import { useApplication, useModelId } from "../application/hooks.js";
import { Command } from "../services/command.js";
import { useLog, useOutput } from "../loggers/hooks.js";
import type { OpenAPIV3 } from "openapi-types";
import { useParameters } from "../application/hooks.js";
import { useDynamicService } from "../core/hooks.js";
import { JSONSchema7 } from "json-schema";
import { IWebContext, IOperationContext } from "../contexts/icontext.js";
import { Service } from "../services/service.js";
import { WebContext } from "../contexts/webcontext.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import type { Storable } from "@webda/models";
import { getMetadata } from "@webda/decorators";
import { isModelRestricted } from "../models/restrict.js";
import { templateVariables } from "../templates/templates.js";
import { emitCoreEvent, useCoreEvents } from "../events/events.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import { FileUtils, JSONUtils } from "@webda/utils";
import { getOperationFeatureFlags } from "../services/featureflags.js";
import * as WebdaError from "../errors/errors.js";
import { inputSchemaToOpenAPI } from "./binding.js";
import { CorsOriginFilter } from "./originfilter.js";

/** Mode used to serve an alias */
export type RouteAliasMode = "rewrite" | "redirect";

/** Full definition of a route alias */
export interface RouteAliasDefinition {
  /**
   * Target URL, relative to the application (routePrefix is applied like routes)
   * Supports ${user.id} and ${params.<name>} placeholders
   */
  target: string;
  /** Methods the alias applies to @default all methods */
  methods?: HttpMethodType[];
  /** rewrite: served in-process, redirect: HTTP redirect to the target @default "rewrite" */
  mode?: RouteAliasMode;
  /** Status code used in redirect mode @default 302 */
  redirectCode?: 301 | 302 | 307 | 308;
  /** Document the alias in OpenAPI @default true for rewrite, false for redirect */
  openapi?: boolean;
}

/**
 * Entry structure for URI template matching
 */
export interface TemplateMatchEntry {
  /**
   * URI template parse
   */
  _uriTemplateParse?: any;
  /**
   * Query params
   */
  _queryParams?: { name: string; required: boolean }[];
  /**
   * Query catch all
   */
  _queryCatchAll?: string;
}

/**
 * Compiled route alias representation for router internal matching
 */
export interface CompiledAlias extends TemplateMatchEntry {
  /**
   * Raw URL
   */
  rawUrl: string;
  /**
   * URL
   */
  url: string;
  /**
   * Definition
   */
  definition: RouteAliasDefinition;
  /**
   * Target
   */
  target: ReturnType<typeof compileAliasTarget>;
}

/**
 * Compile an alias target into a fast resolver
 *
 * Supported placeholders:
 * - `${user.id}`: `ctx.getCurrentUserId()`, throws Unauthorized (401) if undefined
 * - `${params.<name>}`: parameter from alias template (`{name}`, `{+name}`, `{?name}`), empty string if undefined
 * - `${params.<name>*}`: catch-all query object serialized as `key=value&...`, empty string if undefined
 *
 * @param alias - the alias URL template
 * @param target - the target URL pattern
 * @returns compiled resolver with `requiresUser` flag and `resolve` function
 */
export function compileAliasTarget(
  alias: string,
  target: string
): {
  requiresUser: boolean;
  resolve: (ctx: IOperationContext, params: Record<string, any>) => string;
} {
  let requiresUser = false;
  const parts: (string | ((ctx: IOperationContext, params: Record<string, any>) => string))[] = [];
  let lastIndex = 0;
  let placeholderStart = target.indexOf("${", lastIndex);

  while (placeholderStart !== -1) {
    const placeholderEnd = target.indexOf("}", placeholderStart + 2);
    if (placeholderEnd === -1) {
      throw new WebdaError.CodeError(
        "INVALID_ALIAS_TARGET",
        `Unclosed placeholder in alias "${alias}" target "${target}"`
      );
    }
    if (placeholderStart > lastIndex) {
      parts.push(target.substring(lastIndex, placeholderStart));
    }
    const expr = target.substring(placeholderStart + 2, placeholderEnd);
    if (expr === "user.id") {
      requiresUser = true;
      parts.push((ctx: IOperationContext) => {
        const userId = ctx?.getCurrentUserId?.();
        if (userId === undefined || userId === null || userId === "") {
          throw new WebdaError.Unauthorized("User required for alias target");
        }
        return encodeURIComponent(String(userId));
      });
    } else if (/^params\.[a-zA-Z0-9_]+\*$/.test(expr)) {
      const paramName = expr.substring("params.".length, expr.length - 1);
      parts.push((_ctx: IOperationContext, params: Record<string, any>) => {
        const val = params?.[paramName];
        if (val && typeof val === "object") {
          const entries = Object.entries(val);
          if (entries.length === 0) return "";
          return entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&");
        }
        return "";
      });
    } else if (/^params\.[a-zA-Z0-9_]+$/.test(expr)) {
      const paramName = expr.substring("params.".length);
      const isPlus = alias.includes(`{+${paramName}}`);
      parts.push((_ctx: IOperationContext, params: Record<string, any>) => {
        const val = params?.[paramName];
        if (val === undefined || val === null) {
          return "";
        }
        if (isPlus) {
          return String(val).split("/").map(encodeURIComponent).join("/");
        }
        return encodeURIComponent(String(val));
      });
    } else {
      throw new WebdaError.CodeError(
        "INVALID_ALIAS_TARGET",
        `Invalid placeholder "\${${expr}}" in alias "${alias}" target "${target}"`
      );
    }
    lastIndex = placeholderEnd + 1;
    placeholderStart = target.indexOf("${", lastIndex);
  }

  if (lastIndex < target.length) {
    parts.push(target.substring(lastIndex));
  }

  const resolve = (ctx: IOperationContext, params: Record<string, any>): string => {
    let result = parts.map(part => (typeof part === "function" ? part(ctx, params) : part)).join("");
    result = result.replace(/\?&/, "?").replace(/&&+/g, "&").replace(/[?&]$/, "");
    const pathPart = result.split("?")[0];
    if (pathPart.split("/").includes("..")) {
      throw new WebdaError.BadRequest("Path traversal not allowed in alias target");
    }
    return result;
  };

  return {
    requiresUser,
    resolve
  };
}

/** Parameters for the Router service */
export class RouterParameters extends ServiceParameters {
  /**
   * Display a WARNING if a route is overriden
   */
  overrideWarning?: boolean;
  /**
   * Route aliases: key is the alias URL template, value the target
   * @example { "/me": "/users/${user.id}" }
   */
  aliases?: Record<string, string | RouteAliasDefinition>;
  /**
   * Origins allowed to call the API from a browser (CORS), matched on the request `Origin` header
   *
   * Exact origins (`https://ui.example.com`, `http://localhost:5173`), `https://*.example.com` for the
   * subdomains, `"regex:https://pr\\d+\\.example\\.com"` for a regular expression matching the whole origin, or
   * `"*"` for any origin. The origins that are listed may send the cookies of the browser and read the answer; with
   * `"*"` the others may call the API without them only. `{ "url": "https://ui.example.com" }` is the same as its
   * url. Other CORS filters (services with the `cors-filter` capability) can allow more origins.
   *
   * {@link CorsOriginFilter}
   */
  website?: string | string[];
  /**
   * Origins, besides the API's own and the CORS ones, allowed to send a state-changing request or open a WebSocket
   * with the credentials a browser adds by itself (session cookie, client certificate)
   *
   * Same syntax as `website`, without `"*"`. Unlike `website` they get no CORS header: a page of these origins can
   * post a form to the API, not read its answers.
   *
   * {@link CorsOriginFilter}
   */
  csrfOrigins?: string | string[];

  /**
   * Load parameters and normalize aliases
   * @param params - service parameters to load
   * @returns this for chaining
   */
  override load(params: any = {}): this {
    super.load(params);
    if (this.website) {
      // Webda 3 also accepted `{ url }`: its url is an origin like the others, the filter reports one without scheme
      this.website = [].concat(this.website as any).map((entry: any) => {
        if (typeof entry !== "object" || entry === null) return entry;
        return typeof entry.url === "string" ? entry.url : JSON.stringify(entry);
      });
    }
    if (typeof this.csrfOrigins === "string") {
      this.csrfOrigins = [this.csrfOrigins];
    }
    if (this.aliases) {
      const normalized: Record<string, RouteAliasDefinition> = {};
      for (const [key, val] of Object.entries(this.aliases)) {
        const def: RouteAliasDefinition =
          typeof val === "string" ? { target: val, mode: "rewrite" } : { mode: "rewrite", ...val };
        compileAliasTarget(key, def.target);
        normalized[key] = def;
      }
      this.aliases = normalized;
    }
    return this;
  }
}

/**
 * Manage Route resolution
 * @category CoreFeatures
 *
 * @WebdaModda
 */
export class Router<T extends RouterParameters = RouterParameters> extends Service<T> implements IRouter {
  /**
   * Routes
   */
  protected routes: Record<string, RouteInfo[]> = {};
  /**
   * Path map
   */
  protected pathMap: { url: string; config: RouteInfo }[];
  /**
   * Models
   */
  protected models: Map<string, string> = new Map();
  /**
   * Route aliases configuration
   */
  protected aliases: Record<string, RouteAliasDefinition> = {};
  /**
   * Compiled route aliases
   */
  protected aliasMap: CompiledAlias[] = [];
  /**
   * Routes changed since they were last mapped
   *
   * Mapping compiles and sorts every route, so a route added or removed only
   * flags it and the next lookup maps them once
   */
  protected remapNeeded: boolean = false;
  /**
   * Request filters to apply
   */
  private _requestFilters: RequestFilter[] = [];
  /**
   * Request filters to apply for CORS
   */
  private _requestCORSFilters: CORSFilter[] = [];
  /**
   * Origins of the `csrfOrigins` parameter
   */
  protected csrfOrigins: CorsOriginFilter = new CorsOriginFilter([]);
  /**
   * Filter of the `website` parameter, without it when it is not set
   */
  private _websiteFilters: CorsOriginFilter[] = [];
  /**
   * Request headers a browser is allowed to send cross-origin (`Access-Control-Allow-Headers`)
   */
  private _corsAllowedHeaders: string[] = ["Content-Type", "Authorization", "X-Requested-With"];

  /**
   * Registration of a model
   * @param model - the model to use
   * @param url - the URL
   */
  registerModelUrl(model: string, url: string) {
    this.models.set(model, url);
  }

  /**
   * Resolve dependencies and wire up core lifecycle listeners.
   *
   * The Router pulls its inputs from events rather than being driven by
   * `Core.init()` directly:
   *  - `Webda.Init.Services` — scan every resolved service for
   *    `@Route` metadata and filter capabilities.
   *  - `Webda.Init` — finalize the URI template index after all routes
   *    (dynamic or decorator-based) have been registered.
   *
   * @returns the result
   */
  resolve() {
    // Register as the instance router
    useInstanceStorage().router = this;
    // Discover routes + filters once every service is resolved and initialized
    useCoreEvents("Webda.Init.Services", services => {
      const list = Object.values(services) as unknown as Service[];
      this.discoverFilters(list);
      this.discoverRoutes(list);
    });
    // Remap route
    useCoreEvents("Webda.Init", () => {
      this.remapRoutes();
    });
    super.resolve();
    this.parameters.with(({ website, csrfOrigins }) => {
      const allowed = ([] as string[]).concat(csrfOrigins ?? []);
      if (allowed.includes("*")) {
        this.log(
          "WARN",
          "Ignoring '*' in csrfOrigins: every site could make a browser send a request with the session of its visitor"
        );
      }
      this.csrfOrigins = new CorsOriginFilter(allowed.filter(entry => entry !== "*"));
      this._requestCORSFilters = this._requestCORSFilters.filter(
        filter => !this._websiteFilters.includes(filter as CorsOriginFilter)
      );
      // "*" is a filter of its own: the origins that are listed keep the credentials of the browser
      const listed = ([] as string[]).concat(website ?? []);
      const named = listed.filter(entry => entry !== "*");
      this._websiteFilters = [
        ...(named.length ? [new CorsOriginFilter(named)] : []),
        ...(named.length < listed.length ? [new CorsOriginFilter("*")] : [])
      ];
      this._websiteFilters.forEach(filter => this.registerCORSFilter(filter));
    });
    this.parameters.with(params => {
      const aliases = (params.aliases ?? {}) as Record<string, RouteAliasDefinition>;
      Object.assign(this.aliases, aliases);
      if (this.getState() === "running") this.remapRoutes();
      return () => Object.keys(aliases).forEach(url => delete this.aliases[url]);
    });
    return this;
  }

  /**
   * Return the route for model
   * @param model - the model to use
   * @returns the result
   */
  getModelUrl(model: string | Storable) {
    if (typeof model !== "string") {
      model = useModelId(model)!;
    }
    return this.models.get(model);
  }

  /**
   * Include prefix to the url if not present
   * @param url - the URL
   * @returns the result string
   */
  getFinalUrl(url: string): string {
    // We have to replace all @ by %40 as it is allowed in url rfc (https://www.rfc-editor.org/rfc/rfc3986#page-22)
    // But disallowed in https://www.rfc-editor.org/rfc/rfc6570#section-3.2.1
    // Similar for / in query string
    url = url.replace(/@/g, "%40");
    if (url.includes("?")) {
      url = url.substring(0, url.indexOf("?")) + "?" + url.substring(url.indexOf("?") + 1).replace(/\//g, "%2F");
    }
    const prefix = useParameters()?.routePrefix || "";
    if (prefix && url.startsWith(prefix)) {
      return url;
    }
    // Absolute url
    if (url.startsWith("//")) {
      return url.substring(1);
    }
    return `${prefix}${url}`;
  }

  /**
   * Return routes
   * @returns the result
   */
  getRoutes() {
    return this.routes;
  }

  /**
   * Add a route dynamicaly
   *
   * @param {String} url of the route can contains dynamic part like {uuid}
   * @param {Object} info the type of executor
   */
  addRouteToRouter(url: string, info: RouteInfo): void {
    const finalUrl = this.getFinalUrl(url);
    useLog("TRACE", `Add route ${info.methods.join(",")} ${finalUrl}`);
    info.openapi ??= {};
    if (this.routes[finalUrl]) {
      // If route is already added do not do anything
      if (this.routes[finalUrl].includes(info)) {
        return;
      }
      // Check and add warning if same method is used
      if (this.parameters.overrideWarning) {
        const methods = this.routes[finalUrl].map((r: RouteInfo) => r.methods).flat();
        info.methods.forEach(m => {
          if (methods.indexOf(m) >= 0) {
            if (!info.override) {
              useLog("WARN", `${m} ${finalUrl} overlap with another defined route`);
            }
          }
        });
      }
      // Last added need to be overriding
      this.routes[finalUrl].unshift(info);
    } else {
      this.routes[finalUrl] = [info];
    }

    if (this.getState() === "running") {
      // Mapping compiles and sorts every route: defer it to the next lookup
      this.remapNeeded = true;
      if (Object.keys(this.aliases).some(alias => this.getFinalUrl(alias) === finalUrl)) {
        useLog("WARN", `Alias ${finalUrl} shadows route ${finalUrl}`);
      }
    }
  }

  /**
   * Remove a route dynamicly
   *
   * @param {String} url to remove
   * @param info - the information object
   */
  removeRoute(url: string, info?: RouteInfo): void {
    const finalUrl = this.getFinalUrl(url);
    if (!info) {
      delete this.routes[finalUrl];
    } else if (this.routes[finalUrl] && this.routes[finalUrl].includes(info)) {
      this.routes[finalUrl].splice(this.routes[finalUrl].indexOf(info), 1);
    }

    this.remapNeeded = true;
  }

  /**
   * Add a route alias dynamically
   *
   * @param url - the alias URL pattern
   * @param def - target URL or RouteAliasDefinition
   */
  addAlias(url: string, def: string | RouteAliasDefinition): void {
    const normalized: RouteAliasDefinition =
      typeof def === "string" ? { target: def, mode: "rewrite" } : { mode: "rewrite", ...def };
    compileAliasTarget(url, normalized.target);
    this.aliases[url] = normalized;
    if (this.getState() === "running") {
      this.remapRoutes();
    }
  }

  /**
   * Remove a route alias dynamically
   *
   * @param url - the alias URL pattern to remove
   */
  removeAlias(url: string): void {
    delete this.aliases[url];
    if (this.getState() === "running") {
      this.remapRoutes();
    }
  }

  /**
   * Return all registered route aliases
   *
   * @returns map of alias URLs to definitions
   */
  getAliases(): Record<string, RouteAliasDefinition> {
    return { ...this.aliases };
  }

  /**
   * Reinit all routes and aliases
   *
   * It will readd the URITemplates if needed
   * Sort all routes and aliases again
   */
  public remapRoutes() {
    this.mapRoutes();

    // Rebuild aliasMap
    this.aliasMap = [];
    for (const url in this.aliases) {
      const def = this.aliases[url];
      const finalUrl = this.getFinalUrl(url);
      if (this.routes[finalUrl]) {
        useLog("WARN", `Alias ${finalUrl} shadows route ${finalUrl}`);
      }
      useLog("TRACE", `Add alias ${finalUrl} -> ${def.target}`);
      const compiledTarget = compileAliasTarget(url, def.target);
      const templateInfo = this.compileTemplate(finalUrl);
      this.aliasMap.push({
        rawUrl: url,
        url: finalUrl,
        definition: def,
        target: compiledTarget,
        ...templateInfo
      });
    }
    this.aliasMap.sort(this.comparePath);
  }

  /**
   * Compile the URI templates of all routes and sort them by priority
   */
  protected mapRoutes(): void {
    this.remapNeeded = false;
    // Might need to ensure each routes is prefixed
    const prefix = useParameters()?.routePrefix || "";
    if (prefix) {
      Object.keys(this.routes)
        .filter(k => !k.startsWith(prefix))
        .forEach(k => {
          this.routes[this.getFinalUrl(k)] = this.routes[k];
          delete this.routes[k];
        });
    }

    this.initURITemplates(this.routes);

    // Order path desc
    this.pathMap = [];
    for (const i in this.routes) {
      // Might need to trail the query string
      this.routes[i].forEach((config: RouteInfo) => {
        this.pathMap.push({
          url: i,
          config
        });
      });
    }
    this.pathMap.sort(this.comparePath);
  }

  /**
   * Map the routes if they changed since the last mapping
   */
  protected ensureMapped(): void {
    if (this.remapNeeded) {
      this.mapRoutes();
    }
  }

  /**
   * Compare two route paths for sorting, prioritizing literal segments over parameters
   * @param a - the first route
   * @param a.url - the URL of the first route
   * @param b - the second route
   * @param b.url - the URL of the second route
   * @returns the result number
   */
  protected comparePath(a: { url: string }, b: { url: string }): number {
    // Normal node works with localeCompare but not Lambda...
    // Local compare { to a return: 26 on Lambda
    const bs = b.url.replace(/\{[^{}]+}/g, "{}").split("/");
    const as = a.url.replace(/\{[^{}]+}/g, "{}").split("/");
    for (const i in as) {
      if (bs[i] === undefined) return -1;
      if (as[i] === bs[i]) continue;
      if (as[i][0] === "{" && bs[i][0] !== "{") return 1;
      if (as[i][0] !== "{" && bs[i][0] === "{") return -1;
      return bs[i] < as[i] ? -1 : 1;
    }
    return bs.length > as.length ? 1 : 0;
  }

  /**
   * Compile a URI template with optional query parameter handling
   * @param url - the URL pattern
   * @returns compiled template parser and query param definitions
   */
  protected compileTemplate(url: string): Pick<RouteInfo, "_uriTemplateParse" | "_queryParams" | "_queryCatchAll"> {
    if (url.indexOf("{") === -1) {
      return {};
    }
    const idx = url.indexOf("{?");
    let queryOptional = true;
    let _queryParams: { name: string; required: boolean }[] | undefined;
    let _queryCatchAll: string | undefined;
    let _uriTemplateParse: any;

    if (idx >= 0) {
      const query = url.substring(idx + 2, url.length - 1);
      const queryParams: { name: string; required: boolean }[] = [];
      _queryParams = queryParams;
      query.split(",").forEach(q => {
        if (q.endsWith("*")) {
          _queryCatchAll = q.substring(0, q.length - 1);
          return;
        } else if (q.endsWith("+")) {
          _queryCatchAll = q.substring(0, q.length - 1);
          queryOptional = false;
          return;
        } else if (q.endsWith("?")) {
          queryParams.push({ name: q.substring(0, q.length - 1), required: false });
        } else {
          queryOptional = false;
          queryParams.push({ name: q, required: true });
        }
      });
      const templates = [uriTemplates(url.substring(0, idx) + "?{+URITemplateQuery}")];
      const pathTemplate = uriTemplates(url.substring(0, idx));
      if (queryOptional) {
        templates.push(pathTemplate);
      }
      _uriTemplateParse = {
        fromUri: (testUrl: string) => {
          return templates.reduce((v, t) => (v ? v : t.fromUri(testUrl)), undefined);
        },
        varNames: [...pathTemplate.varNames, ...queryParams.map(q => q.name)]
      };
    } else {
      _uriTemplateParse = uriTemplates(url);
    }
    return {
      _uriTemplateParse,
      _queryParams,
      _queryCatchAll
    };
  }

  /**
   * Init URI templates
   * @hidden
   * @param config - the configuration
   */
  protected initURITemplates(config: Record<string, RouteInfo[]>): void {
    // Prepare the URI parser
    for (const map in config) {
      const compiled = this.compileTemplate(map);
      if (compiled._uriTemplateParse) {
        config[map].forEach((e: RouteInfo) => {
          e._uriTemplateParse = compiled._uriTemplateParse;
          e._queryParams = compiled._queryParams;
          e._queryCatchAll = compiled._queryCatchAll;
        });
      }
    }
  }

  /**
   * What a request URL is matched against for a route: a route declaring a
   * query template (`{?q,page?}`, `{?rest*}`) matches the whole URL, any other
   * route matches the path alone, so an extra query string (`?v=123`) neither
   * prevents the match nor ends up in a path variable
   * @param routeUrl - the route URL
   * @param finalUrl - the request URL, from `getFinalUrl`
   * @returns the URL to match
   */
  protected getMatchTarget(routeUrl: string, finalUrl: string): string {
    return routeUrl.includes("{?") ? finalUrl : finalUrl.split("?")[0];
  }

  /**
   * Read the variables of a URL with the template of an entry
   * @param entry - route or alias info
   * @param target - the URL to match, from `getMatchTarget`
   * @returns the variables, undefined when the URL does not match the template
   * @throws WebdaError.BadRequest when a variable holds a malformed percent-encoding
   */
  protected parseTemplate(entry: TemplateMatchEntry, target: string): Record<string, any> | undefined {
    try {
      return entry._uriTemplateParse.fromUri(target, { strict: true });
    } catch (err) {
      if (err instanceof URIError) {
        throw new WebdaError.BadRequest("Malformed URL");
      }
      throw err;
    }
  }

  /**
   * Match a URL against an entry (route or alias)
   * @param entry - route or alias info
   * @param routeUrl - the route or alias URL template
   * @param finalUrl - the incoming request URL
   * @returns extracted parameters map, or undefined if no match
   */
  protected matchTemplate(
    entry: TemplateMatchEntry,
    routeUrl: string,
    finalUrl: string
  ): Record<string, any> | undefined {
    const target = this.getMatchTarget(routeUrl, finalUrl);
    // If url is strictly equal
    if (routeUrl === target) {
      return {};
    }

    if (entry._uriTemplateParse === undefined) {
      return undefined;
    }
    const parse_result = this.parseTemplate(entry, target);
    if (parse_result !== undefined) {
      const parseUrl = new URL(`http://localhost${finalUrl}`);
      if (entry._queryCatchAll) {
        parse_result[entry._queryCatchAll] = Object.fromEntries(
          [...new Set(parseUrl.searchParams.keys())]
            .filter(key => !entry._queryParams?.some(q => q.name === key))
            .map(key => {
              const values = parseUrl.searchParams.getAll(key);
              return [key, values.length > 1 ? values : values[0]];
            })
        );
      }
      // Check for each params
      let mandatoryParams = true;
      entry._queryParams?.forEach(q => {
        if (!parseUrl.searchParams.has(q.name)) {
          mandatoryParams &&= !q.required;
          return;
        }
        const values = parseUrl.searchParams.getAll(q.name);
        parse_result[q.name] = values.length > 1 ? values : values[0];
      });
      // Skip if we miss mandatory params
      if (!mandatoryParams) {
        return undefined;
      }
      if (parse_result.URITemplateQuery) {
        delete parse_result.URITemplateQuery;
      }
      return parse_result;
    }
    return undefined;
  }

  /**
   * Resolve an incoming URL against route aliases
   * @param ctx - the operation context
   * @param method - the HTTP method
   * @param url - the URL to resolve (relative to prefix)
   * @returns resolved alias target and metadata, or undefined
   */
  public resolveAlias(
    ctx: IWebContext,
    method: HttpMethodType,
    url: string
  ): { alias: string; url: string; mode: RouteAliasMode; redirectCode?: number } | undefined {
    this.ensureMapped();
    const finalUrl = this.getFinalUrl(url);
    for (const aliasEntry of this.aliasMap) {
      if (aliasEntry.definition.methods && !aliasEntry.definition.methods.includes(method)) {
        continue;
      }
      const params = this.matchTemplate(
        aliasEntry,
        aliasEntry.url,
        aliasEntry.rawUrl.startsWith("//") ? url : finalUrl
      );
      if (params !== undefined) {
        let resolvedTarget = aliasEntry.target.resolve(ctx, params);
        // Query string propagation: if the alias template does not declare a query ({?...}),
        // append the original request query string to the target.
        if (!aliasEntry.url.includes("{?")) {
          const qIdx = url.indexOf("?");
          if (qIdx !== -1) {
            const queryStr = url.substring(qIdx + 1);
            if (queryStr) {
              const sep = resolvedTarget.includes("?") ? "&" : "?";
              resolvedTarget = `${resolvedTarget}${sep}${queryStr}`;
            }
          }
        }
        return {
          alias: aliasEntry.rawUrl,
          url: resolvedTarget,
          mode: aliasEntry.definition.mode as RouteAliasMode,
          redirectCode: aliasEntry.definition.redirectCode
        };
      }
    }
    return undefined;
  }

  /**
   * Get all method for a specific url
   * @param url - the URL
   * @returns the list of results
   */
  getRouteMethodsFromUrl(url: string): HttpMethodType[] {
    this.ensureMapped();
    const finalUrl = this.getFinalUrl(url);
    const methods = new Set<HttpMethodType>();
    for (const i in this.pathMap) {
      const routeUrl = this.pathMap[i].url;
      const map = this.pathMap[i].config;
      const target = this.getMatchTarget(routeUrl, finalUrl);

      if (
        routeUrl !== target &&
        (map._uriTemplateParse === undefined || this.parseTemplate(map, target) === undefined)
      ) {
        continue;
      }

      map.methods.forEach(m => methods.add(m));
    }
    for (const aliasEntry of this.aliasMap) {
      const params = this.matchTemplate(
        aliasEntry,
        aliasEntry.url,
        aliasEntry.rawUrl.startsWith("//") ? url : finalUrl
      );
      if (params !== undefined) {
        const placeholderCtx = aliasEntry.target.requiresUser
          ? ({ getCurrentUserId: () => "__placeholder__" } as any)
          : ({} as any);
        try {
          const resolvedTarget = aliasEntry.target.resolve(placeholderCtx, params);
          const targetFinalUrl = this.getFinalUrl(resolvedTarget);
          for (const i in this.pathMap) {
            const routeUrl = this.pathMap[i].url;
            const map = this.pathMap[i].config;
            const target = this.getMatchTarget(routeUrl, targetFinalUrl);
            if (
              routeUrl === target ||
              (map._uriTemplateParse !== undefined && this.parseTemplate(map, target) !== undefined)
            ) {
              map.methods.forEach(m => {
                if (!aliasEntry.definition.methods || aliasEntry.definition.methods.includes(m)) {
                  methods.add(m);
                }
              });
            }
          }
        } catch {
          // ignore error during method discovery
        }
      }
    }
    return Array.from(methods);
  }

  /**
   * Get the route of a method / url, without changing the context
   *
   * A lookup: the parameters of the route found are not set on `ctx` (a request filter looking a route up would
   * otherwise replace the parameters of the route the request runs). The router sets them when it executes the
   * request.
   * @param _ctx - the operation context, unused: kept for compatibility
   * @param method - the HTTP method
   * @param url - the URL, with its query string for the routes declaring a query template (`{?q}`)
   * @returns the route, undefined when none matches
   */
  public getRouteFromUrl(_ctx: IWebContext, method: HttpMethodType, url: string) {
    return this.matchRoute(method, url)?.config;
  }

  /**
   * Find the route of a method / url with the parameters it would get, without changing any context
   * @param method - the HTTP method
   * @param url - the URL, with its query string for the routes declaring a query template (`{?q}`)
   * @returns the url template, the route and its parameters, undefined when none matches
   */
  public getRouteMatch(
    method: HttpMethodType,
    url: string
  ): { url: string; route: RouteInfo; parameters: Record<string, any> } | undefined {
    const match = this.matchRoute(method, url);
    return match && { url: match.url, route: match.config, parameters: match.parameters ?? {} };
  }

  /**
   * Find the route of a method / url, with its url template
   * @param method - the HTTP method
   * @param url - the URL
   * @returns the url template, the route and the parameters of its template (undefined for a route without template
   * variables), undefined when none matches
   */
  protected matchRoute(
    method: HttpMethodType,
    url: string
  ): { url: string; config: RouteInfo; parameters?: Record<string, any> } | undefined {
    this.ensureMapped();
    const finalUrl = this.getFinalUrl(url);
    // Search for the route
    for (const i in this.pathMap) {
      const routeUrl = this.pathMap[i].url;
      const map = this.pathMap[i].config;

      // Check method
      if (map.methods.indexOf(method) === -1) {
        continue;
      }

      const params = this.matchTemplate(map, routeUrl, finalUrl);
      if (params !== undefined) {
        const templated = map._uriTemplateParse !== undefined && routeUrl !== this.getMatchTarget(routeUrl, finalUrl);
        return { ...this.pathMap[i], ...(templated ? { parameters: params } : {}) };
      }
    }
  }

  /**
   * Convert a schema name or object to an OpenAPI $ref or inline schema
   * @param schema - the schema object
   * @returns the result
   */
  protected getOpenAPISchema(schema?: JSONSchema7 | string): OpenAPIV3.ReferenceObject | OpenAPIV3.SchemaObject {
    if (!schema) {
      return {
        $ref: "#/components/schemas/Object"
      };
    } else if (typeof schema === "string") {
      return {
        $ref: "#/components/schemas/" + schema
      };
    }
    return schema as OpenAPIV3.SchemaObject;
  }
  /**
   * Add all known routes to paths
   *
   * @param openapi to complete
   * @param skipHidden add hidden routes or not
   */
  completeOpenAPI(openapi: OpenAPIV3.Document, skipHidden: boolean = true) {
    this.ensureMapped();
    openapi.tags ??= [];
    const openapiTags = openapi.tags;
    const hasTag = (tag: string) => openapiTags.find(t => t.name === tag) !== undefined;
    for (const i in this.routes) {
      this.routes[i].forEach((route: RouteInfo) => {
        const routeOpenapi: OpenAPIWebdaDefinition = templateVariables(
          route.openapi || {},
          useDynamicService(route.executor).getOpenApiReplacements()
        );
        route.openapi = routeOpenapi;
        if (routeOpenapi.hidden && skipHidden) {
          return;
        }
        routeOpenapi.hidden = false;
        let path = i;
        if (i.indexOf("{?") >= 0) {
          path = i.substring(0, i.indexOf("{?"));
        }
        const pathItem: OpenAPIV3.PathItemObject = (openapi.paths[path] ??= {});
        if (route._uriTemplateParse) {
          const pathParams: (OpenAPIV3.ReferenceObject | OpenAPIV3.ParameterObject)[] = [];
          pathItem.parameters = pathParams;
          route._uriTemplateParse.varNames.forEach((varName: string) => {
            const queryParam = route._queryParams?.find(i => i.name === varName);
            if (queryParam) {
              let name = varName;
              if (name.startsWith("*")) {
                name = name.substr(1);
              }
              pathParams.push({
                name,
                in: "query",
                required: queryParam.required,
                schema: {
                  type: "string"
                }
              });
              return;
            }
            pathParams.push({
              // ^[a-zA-Z0-9._$-]+$] is the official regex of AWS
              name: varName.replace(/[^a-zA-Z0-9._$-]/g, ""),
              in: "path",
              required: true,
              schema: {
                type: "string"
              }
            });
          });
        }
        route.methods.forEach(method => {
          const methodKey = method.toLowerCase() as Lowercase<HttpMethodType>;
          const methodOpenapi = routeOpenapi[methodKey];
          let responses: { [key: string]: OpenAPIV3.ResponseObject } | undefined;
          let schema: OpenAPIV3.ReferenceObject | OpenAPIV3.SchemaObject | undefined;
          let description: string | undefined;
          let summary: string | undefined;
          let operationId: string | undefined;
          let requestBody: OpenAPIV3.ReferenceObject | OpenAPIV3.RequestBodyObject | undefined;
          const tags = routeOpenapi.tags ?? [];
          // Refactor here
          if (methodOpenapi) {
            responses = methodOpenapi.responses as { [key: string]: OpenAPIV3.ResponseObject } | undefined;
            schema = this.getOpenAPISchema(methodOpenapi.schemas?.output);
            description = methodOpenapi.description;
            summary = methodOpenapi.summary;
            operationId = methodOpenapi.operationId;
            tags.push(...(methodOpenapi.tags || []));
            requestBody = methodOpenapi.requestBody as
              OpenAPIV3.ReferenceObject | OpenAPIV3.RequestBodyObject | undefined;
          }
          const finalResponses: { [key: string]: OpenAPIV3.ResponseObject } = responses || {
            200: {
              description: "Operation success"
            }
          };
          for (const j in finalResponses) {
            // Add default answer
            const code = parseInt(j);
            if (code < 300 && code >= 200 && !finalResponses[j].description) {
              finalResponses[j].description = "Operation success";
              finalResponses[j].content ??= {};
              finalResponses[j].content["application/json"] = {
                schema
              };
            }
          }
          // Add the service name if no tags are defined
          if (tags.length === 0) {
            tags.push(route.executor);
          }
          const desc: OpenAPIV3.OperationObject = {
            tags,
            responses: finalResponses,
            description,
            summary,
            operationId,
            requestBody,
            parameters: methodOpenapi?.parameters as
              (OpenAPIV3.ReferenceObject | OpenAPIV3.ParameterObject)[] | undefined
          };
          // The spec is static: a flagged operation stays in it, with its gate documented
          const flags = operationId ? getOperationFeatureFlags(operationId) : [];
          if (flags.length > 0) {
            (desc as Record<string, unknown>)["x-webda-feature-flag"] = flags.length === 1 ? flags[0] : flags;
          }
          if (methodKey.startsWith("p") && methodOpenapi?.schemas?.input) {
            // Add request schema if exist
            desc.requestBody ??= {
              content: {
                "application/json": {
                  schema: this.getOpenAPISchema(methodOpenapi.schemas.input)
                }
              }
            };
          }
          pathItem[methodKey] = desc;
          tags
            .filter(tag => !hasTag(tag))
            .forEach(tag =>
              openapiTags.push({
                name: tag
              })
            );
        });
      });
    }

    // Document aliases
    const routePaths = Object.keys(openapi.paths);
    for (const aliasEntry of this.aliasMap) {
      const def = aliasEntry.definition;
      const isHidden = def.openapi === false || (def.mode === "redirect" && def.openapi !== true);
      if (isHidden && skipHidden) {
        continue;
      }
      let path = aliasEntry.url;
      if (path.indexOf("{?") >= 0) {
        path = path.substring(0, path.indexOf("{?"));
      }
      const aliasPathItem: OpenAPIV3.PathItemObject = (openapi.paths[path] ??= {});
      const aliasDeclaredPathParams: string[] = [];
      if (aliasEntry._uriTemplateParse) {
        const aliasParams: (OpenAPIV3.ReferenceObject | OpenAPIV3.ParameterObject)[] = [];
        aliasPathItem.parameters = aliasParams;
        aliasEntry._uriTemplateParse.varNames.forEach((varName: string) => {
          const queryParam = aliasEntry._queryParams?.find(i => i.name === varName);
          if (queryParam) {
            aliasParams.push({
              name: varName,
              in: "query",
              required: queryParam.required,
              schema: {
                type: "string"
              }
            });
            return;
          }
          const cleanName = varName.replace(/[^a-zA-Z0-9._$-]/g, "");
          aliasDeclaredPathParams.push(cleanName);
          aliasParams.push({
            name: cleanName,
            in: "path",
            required: true,
            schema: {
              type: "string"
            }
          });
        });
      }

      if (def.mode === "redirect") {
        const methodsToCheck = def.methods || ["GET"];
        methodsToCheck.forEach(m => {
          aliasPathItem[m.toLowerCase() as Lowercase<HttpMethodType>] = {
            summary: `Redirect to ${def.target}`,
            responses: {
              [def.redirectCode || 302]: {
                description: `Redirect to ${def.target}`
              }
            }
          };
        });
        continue;
      }

      // Rewrite mode: sample expansion of target
      const sampleUrl = def.target.replace(/\$\{[^}]+\}/g, "sample");
      const targetOperations: { method: HttpMethodType; op: OpenAPIV3.OperationObject }[] = [];
      const allMethods: HttpMethodType[] = ["GET", "POST", "PUT", "DELETE", "PATCH"];
      const allowedMethods = def.methods ? def.methods : allMethods;

      for (const p of routePaths) {
        const pTemplate = uriTemplates(p);
        const samplePath = sampleUrl.split("?")[0];
        if (p === samplePath || pTemplate.fromUri(samplePath, { strict: true }) !== undefined) {
          for (const m of allowedMethods) {
            const candidateOp = openapi.paths[p]?.[m.toLowerCase() as Lowercase<HttpMethodType>];
            if (candidateOp) {
              targetOperations.push({ method: m, op: JSON.parse(JSON.stringify(candidateOp)) });
            }
          }
        }
      }

      if (targetOperations.length > 0) {
        for (const { method, op } of targetOperations) {
          if (op.operationId) {
            op.operationId = `${op.operationId}Alias`;
          }
          op.description = op.description ? `Alias of ${def.target}: ${op.description}` : `Alias of ${def.target}`;
          if (op.parameters) {
            op.parameters = op.parameters.filter(param => {
              if ("in" in param && param.in === "path") {
                return aliasDeclaredPathParams.includes(param.name);
              }
              return true;
            });
          }
          aliasPathItem[method.toLowerCase() as Lowercase<HttpMethodType>] = op;
        }
      } else {
        const methodsToEmit = def.methods || ["GET"];
        for (const m of methodsToEmit) {
          aliasPathItem[m.toLowerCase() as Lowercase<HttpMethodType>] = {
            summary: `Alias of ${def.target}`,
            responses: {
              200: {
                description: "Operation success"
              }
            }
          };
        }
      }
    }
  }

  /**
   * Execute the matched route handler for a web context
   * @param ctx - the operation context
   */
  async execute(ctx: WebContext<any, any, any>) {
    const httpContext = ctx.getHttpContext();
    const method = httpContext.getMethod();
    // Routes are relative to the prefix (API Gateway stage, custom domain base path…)
    const url = httpContext.getRelativeUri();

    // CORS response headers: only for an Origin accepted by the CORS filters
    const origin = httpContext.getUniqueHeader("origin");
    const hasOrigin = !!origin;
    // An opaque origin (`Origin: null`: sandboxed iframe, file://, redirect) is never allowed: echoing it would
    // allow every opaque origin at once
    const corsAllowed = origin !== "null" && (hasOrigin || method === "OPTIONS") && (await this.checkCORSRequest(ctx));
    if (hasOrigin) {
      // The response depends on the Origin whether it is accepted or not
      this.addVary(ctx, "Origin");
      if (corsAllowed) {
        this.setCorsHeaders(ctx, await this.checkCORSRequest(ctx, true));
      }
    }

    // Handle CORS preflight
    if (method === "OPTIONS") {
      const methods = this.getRouteMethodsFromUrl(url);
      if (methods.length > 0 && corsAllowed) {
        ctx.setHeader("Access-Control-Allow-Methods", methods.join(","));
        // Keep what a server already allowed (e.g. echoed Access-Control-Request-Headers)
        const existing = String(ctx.getResponseHeaders()["Access-Control-Allow-Headers"] ?? "");
        ctx.setHeader("Access-Control-Allow-Headers", this.mergeHeaderNames(existing, this.getCorsAllowedHeaders()));
        // Let the browser cache the preflight (same as the Lambda server), unless already set
        if (ctx.getResponseHeaders()["Access-Control-Max-Age"] === undefined) {
          ctx.setHeader("Access-Control-Max-Age", "3600");
        }
        ctx.writeHead(204);
        return;
      }
      this.writeNotFound(ctx, method, url);
      return;
    }

    let targetUrl = url;
    const resolved = this.resolveAlias(ctx, method, url);
    if (resolved) {
      if (resolved.mode === "redirect") {
        await this.discardForeignCookies(ctx);
        const redirectUrl = httpContext.getAbsoluteUrl(resolved.url);
        const code = resolved.redirectCode || 302;
        ctx.writeHead(code, { Location: redirectUrl });
        return;
      }
      ctx.setExtension("routeAlias", { alias: resolved.alias, target: resolved.url });
      targetUrl = resolved.url;
    }

    const match = this.matchRoute(method, targetUrl);
    // The parameters of the route the request runs (a lookup through getRouteFromUrl never sets them)
    if (match?.parameters) {
      ctx.setParameters(match.parameters);
    }
    if (!match) {
      await this.discardForeignCookies(ctx);
      this.writeNotFound(ctx, method, targetUrl);
      return;
    }
    const info = match.config;
    // Report the route template, without its query part: `/tasks/{uuid}` for `/tasks/1234` (e.g. a span name)
    emitCoreEvent("Webda.UpdateContextRoute", { context: ctx, route: match.url.replace(/\{\?[^}]*\}$/, "") });

    // Check request filters (authentication, etc.)
    if (!(await this.checkRequest(ctx))) {
      ctx.writeHead(403);
      return;
    }

    // Execute the route handler
    if (typeof info._method === "function") {
      await info._method(ctx);
    } else if (info._method && info.executor) {
      const service = useDynamicService<any>(info.executor);
      if (service && typeof service[info._method] === "function") {
        await service[info._method](ctx);
      }
    }
  }

  /**
   * Answer a request no route matches: 404 with the same error body a thrown
   * `NotFound` gets, so clients don't receive an empty response
   * @param ctx - the web context
   * @param method - the HTTP method
   * @param url - the requested URL
   */
  protected writeNotFound(ctx: WebContext<any, any, any>, method: string, url: string) {
    emitCoreEvent("Webda.404", { context: ctx });
    ctx.writeHead(404);
    ctx.write({ error: { code: "NOT_FOUND", message: `No route for ${method} ${url}` } });
  }

  /**
   * Verify if a request can be done: the request filters, then the origin of the request
   *
   * Every transport asks it before it runs a request or accepts a WebSocket. The answer to a refused request sets no
   * cookie.
   * @param ctx - the operation context
   * @returns true if the condition is met
   */
  async checkRequest(ctx: IWebContext): Promise<boolean> {
    // Do not need to filter on OPTIONS as CORS is for that
    if (ctx.getHttpContext().getMethod() === "OPTIONS") {
      return true;
    }
    let allowed: boolean;
    try {
      allowed =
        this._requestFilters.length === 0 ||
        (await Promise.all(this._requestFilters.map(filter => filter.checkRequest(ctx, "AUTH")))).some(v => v);
    } catch (err) {
      await this.discardForeignCookies(ctx);
      throw err;
    }
    if (allowed && (await this.checkRequestOrigin(ctx))) {
      return true;
    }
    this.discardCookies(ctx);
    return false;
  }

  /**
   * Answer a request without any cookie
   * @param ctx - the operation context, that has no response cookies on every transport
   */
  protected discardCookies(ctx: IWebContext): void {
    (<Partial<WebContext>>(<unknown>ctx)).discardCookies?.();
  }

  /**
   * Answer without any cookie a request that another site makes a browser send
   *
   * It arrives without the `SameSite` cookies of the browser, so the cookie of the anonymous session it gets would
   * replace the one of the user.
   * @param ctx - the operation context
   */
  protected async discardForeignCookies(ctx: IWebContext): Promise<void> {
    if (!(await this.checkRequestOrigin(ctx))) {
      this.discardCookies(ctx);
    }
  }

  /**
   * Refuse the request a page of another site makes a browser send
   *
   * A browser adds the session cookie and the client certificate by itself, whoever wrote the page. So a request
   * that changes something (any method but GET and HEAD) or opens a WebSocket must come from the API's own origin,
   * from an origin of `csrfOrigins` or from one the CORS filters accept. It is decided from the `Origin` header,
   * that browsers send with these requests, and from `Sec-Fetch-Site` when there is no `Origin`; neither the
   * content type nor the login state of the session matter. A request with neither header does not come from a
   * browser and is accepted. A request that only carries credentials its sender chose to add
   * ({@link hasOnlyExplicitCredentials}) is not concerned.
   * @param ctx - the operation context
   * @returns false when the request must be refused
   */
  protected async checkRequestOrigin(ctx: IWebContext): Promise<boolean> {
    const httpCtx = ctx.getHttpContext();
    const method: string = httpCtx.getMethod();
    const isWebSocket = httpCtx.getUniqueHeader("upgrade", "").toLowerCase() === "websocket";
    if ((method === "GET" || method === "HEAD") && !isWebSocket) {
      return true;
    }
    if (this.hasOnlyExplicitCredentials(ctx)) {
      return true;
    }
    const origin = httpCtx.getUniqueHeader("origin");
    if (!origin) {
      const site = httpCtx.getUniqueHeader("sec-fetch-site");
      return !site || site === "same-origin" || site === "none";
    }
    if (origin === "null") {
      return false;
    }
    // The request carries what a browser adds by itself: a filter that does not allow credentials cannot accept it
    return origin === httpCtx.getOrigin() || this.csrfOrigins.matches(origin) || this.checkCORSRequest(ctx, true);
  }

  /**
   * Whether the request is authenticated by what its sender added on purpose (a Bearer token, or a signature a
   * request filter verified and reported with the `explicitCredentials` extension of the context), and carries
   * nothing a browser adds by itself: no cookie, no client certificate
   * @param ctx - the operation context
   * @returns true when no ambient credential takes part in the request
   */
  protected hasOnlyExplicitCredentials(ctx: IWebContext): boolean {
    const httpCtx = ctx.getHttpContext();
    if (httpCtx.getClientCertificate()?.verified || Object.keys(httpCtx.getCookies() ?? {}).length > 0) {
      return false;
    }
    // A stateless session comes from a Bearer token
    return Boolean(ctx.getSession()?.stateless || ctx.getExtension("explicitCredentials"));
  }

  /**
   * Allow additional request headers on cross-origin requests
   *
   * They are listed in `Access-Control-Allow-Headers` of the preflight response
   * @param names - header names to allow (already allowed ones are ignored)
   */
  addCorsAllowedHeaders(...names: string[]): void {
    for (const name of names) {
      if (!this._corsAllowedHeaders.some(h => h.toLowerCase() === name.toLowerCase())) {
        this._corsAllowedHeaders.push(name);
      }
    }
  }

  /**
   * Get the request headers allowed on cross-origin requests
   * @returns a copy of the allowed header names
   */
  getCorsAllowedHeaders(): string[] {
    return [...this._corsAllowedHeaders];
  }

  /**
   * Set the CORS response headers for a request whose Origin was accepted
   *
   * The origin is always echoed (never `*`). Credentials (the cookies and the client certificate a browser adds) are
   * allowed unless the origin is only accepted by filters that do not allow them (`allowCredentials: false`)
   * @param ctx - the operation context
   * @param credentials - whether the browser may send its credentials and read the answer
   */
  protected setCorsHeaders(ctx: IWebContext, credentials: boolean = true): void {
    ctx.setHeader("Access-Control-Allow-Origin", ctx.getHttpContext().getUniqueHeader("origin")!);
    if (credentials) {
      ctx.setHeader("Access-Control-Allow-Credentials", "true");
    }
  }

  /**
   * Merge header names case-insensitively, keeping the first spelling
   * @param current - comma separated header names
   * @param added - names to add
   * @returns comma separated header names
   */
  mergeHeaderNames(current: string, added: string[]): string {
    const result: string[] = [];
    for (const name of [...current.split(","), ...added].map(n => n.trim()).filter(n => n)) {
      if (!result.some(h => h.toLowerCase() === name.toLowerCase())) result.push(name);
    }
    return result.join(", ");
  }

  /**
   * Add a value to the `Vary` response header, keeping the existing ones
   *
   * Note: a later `setHeader("Vary", ...)` replaces the whole value, the context has no hook to prevent it
   * @param ctx - the operation context
   * @param value - the header name to vary on
   */
  protected addVary(ctx: IWebContext, value: string): void {
    ctx.setHeader("Vary", this.mergeHeaderNames(String(ctx.getResponseHeaders()["Vary"] ?? ""), [value]));
  }

  /**
   * Verify if an origin is allowed to do request on the API
   *
   * @param context Context of the request
   * @param ctx - the operation context
   * @param credentials - only ask the filters whose origins may send the credentials of the browser
   * @returns true if the condition is met
   */
  protected async checkCORSRequest(ctx: IWebContext, credentials: boolean = false): Promise<boolean> {
    const filters = this._requestCORSFilters.filter(filter => !credentials || filter.allowCredentials !== false);
    return (await Promise.all(filters.map(filter => filter.checkRequest(ctx, "CORS")))).some(v => v);
  }

  /**
   * Export the OpenAPI definition as JSON to stdout
   * @param output - file path to write to (prints to stdout if omitted)
   * @param includeHidden - include hidden routes in the output
   */
  @Command("openapi", { description: "Export the OpenAPI definition", requires: ["router", "rest-domain"] })
  openapi(
    /**
     * Output
     * @alias o @description Output file path (stdout if omitted)
     */
    output?: string,
    /** @description Include hidden routes */
    includeHidden?: boolean
  ) {
    const doc = this.exportOpenAPI(!includeHidden);
    const json = JSON.stringify(doc, undefined, 2);
    if (output) {
      FileUtils.save(doc, output);
      useLog("INFO", `OpenAPI definition written to ${output}`);
    } else {
      useOutput(json);
    }
  }

  /**
   * Export OpenAPI
   * @param skipHidden - whether to skip hidden entries
   * @returns the result
   */
  exportOpenAPI(skipHidden: boolean = true): OpenAPIV3.Document {
    const packageInfo = useApplication().getPackageDescription();
    let contact: OpenAPIV3.ContactObject | undefined;
    if (typeof packageInfo.author === "string") {
      contact = {
        name: packageInfo.author
      };
    } else if (packageInfo.author) {
      contact = packageInfo.author;
    }
    let license: OpenAPIV3.LicenseObject | undefined;
    if (typeof packageInfo.license === "string") {
      license = {
        name: packageInfo.license
      };
    } else if (packageInfo.license) {
      license = packageInfo.license;
    }
    const openapi: OpenAPIV3.Document = mergeConfigurations(
      {
        openapi: "3.0.3",
        info: {
          description: packageInfo.description,
          version: packageInfo.version || "0.0.0",
          title: packageInfo.title || "Webda-based application",
          termsOfService: packageInfo.termsOfService,
          contact,
          license
        },
        components: {
          schemas: {
            Object: {
              type: "object" as const
            }
          }
        },
        paths: {},
        tags: []
      },
      useApplication().getCurrentConfiguration().openapi || {}
    ) as OpenAPIV3.Document;
    openapi.components ??= {};
    openapi.components.schemas ??= {};
    const componentSchemas = openapi.components.schemas as Record<string, any>;
    const app = useApplication();
    const models = app.getModels();
    const schemas = app.getSchemas();
    const aliases: Record<string, string> = {};
    const operationSchemas = new Set(
      Object.values(useInstanceStorage().operations ?? {}).flatMap(op => [op.input, op.output])
    );
    // `<model>.<action>.input` of an action `@Restrict` keeps out of the domain
    const isRestrictedAction = (schema: string) =>
      Object.keys(models).some(
        id =>
          models[id] &&
          schema.startsWith(`${id}.`) &&
          isModelRestricted(models[id], schema.substring(id.length + 1, schema.lastIndexOf(".")))
      );
    // Copy all input/output from actions
    for (const i in schemas) {
      if (!(i.endsWith(".input") || i.endsWith(".output") || operationSchemas.has(i))) {
        continue;
      }
      if (!operationSchemas.has(i) && isRestrictedAction(i)) {
        continue;
      }
      componentSchemas[i] ??= schemas[i];
      // Not sure how to test following
      /* c8 ignore next 5 */
      for (const j in schemas[i].definitions) {
        componentSchemas[j] ??= schemas[i].definitions[j];
      }
    }
    for (const i in models) {
      const model = models[i];
      // Nothing of the model is in the domain: it is documented only when an operation of a service carries it
      if (model && isModelRestricted(model) && !operationSchemas.has(i) && !operationSchemas.has(`${i}?`)) {
        continue;
      }
      let desc: JSONSchema7 = {
        type: "object"
      };
      const modelName = model.name || i.split("/").pop()!;
      aliases[i] = modelName;
      // A copy: the definitions move to components below, the application schema must keep them for validation.
      // A JSON one: schemas are JSON, and those of a webda.config.jsonc are JSONC proxies structuredClone rejects
      const appSchema = useApplication().getSchema(i);
      const schema: JSONSchema7 | undefined = appSchema ? JSONUtils.duplicate(appSchema) : undefined;
      if (schema) {
        for (const j in schema.definitions) {
          componentSchemas[j] ??= schema.definitions[j];
        }
        delete schema.definitions;
        desc = schema;
      }
      // Remove empty required as openapi does not like that
      // Our compiler is not generating this anymore but it is additional protection
      /* v8 ignore start */
      if (desc.required && desc.required.length === 0) {
        delete desc.required;
      }
      /* v8 ignore stop */
      // Remove $schema
      delete desc.$schema;
      // Rename all #/definitions/ by #/components/schemas/
      componentSchemas[modelName] = JSON.parse(
        JSON.stringify(desc).replace(/#\/definitions\//g, "#/components/schemas/")
      );
      // For the templates of a client generator: which schemas are models, and which one
      componentSchemas[modelName]["x-webda-model"] = i;
    }
    for (const [name, schema] of Object.entries(componentSchemas)) {
      componentSchemas[name] = inputSchemaToOpenAPI(schema);
    }
    this.completeOpenAPI(openapi, skipHidden);
    openapi.tags?.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    const paths: OpenAPIV3.PathsObject = {};
    Object.keys(openapi.paths)
      .sort()
      .forEach(i => (paths[i] = openapi.paths[i]));
    openapi.paths = paths;

    return normalizeOpenAPI(openapi, aliases);
  }

  /**
   * Register a request filtering
   *
   * Will apply to all requests, a filter already registered is ignored
   * @param filter - the filter to apply
   */
  registerRequestFilter(filter: RequestFilter) {
    if (!this._requestFilters.includes(filter)) this._requestFilters.push(filter);
  }

  /**
   * Register a CORS request filtering
   *
   * An origin is accepted when one of the filters accepts it, a filter already registered is ignored
   * @param filter - the filter to apply
   */
  registerCORSFilter(filter: CORSFilter) {
    if (!this._requestCORSFilters.includes(filter)) this._requestCORSFilters.push(filter);
  }

  /**
   * Auto-discover services that declare `request-filter` or `cors-filter` capabilities
   * and register them with the Router.
   *
   * Called during framework initialization (after all services are resolved and
   * initialized) to replace manual `registerRequestFilter(this)` calls. Iterates
   * all services, checks their {@link Service.getCapabilities} return value, and
   * registers matching services as request or CORS filters.
   *
   * @param services - Iterable of initialized services to scan for filter capabilities
   *
   * @example
   * ```typescript
   * // Called automatically by Core.init():
   * router.discoverFilters(Object.values(this.services));
   *
   * // A service with "request-filter" capability is auto-registered:
   * class HawkService extends Service implements RequestFilter {
   *   // getCapabilities() returns { "request-filter": {}, "cors-filter": {} }
   *   // → automatically registered with router as both request and CORS filter
   * }
   * ```
   */
  discoverFilters(services: Iterable<Service>): void {
    for (const service of services) {
      // Services that failed to construct are kept as undefined entries
      if (!service) continue;
      const caps = service.getCapabilities();
      if ("request-filter" in caps) {
        this.registerRequestFilter(service as unknown as RequestFilter);
      }
      if ("cors-filter" in caps) {
        this.registerCORSFilter(service as unknown as CORSFilter);
      }
    }
  }

  /**
   * Find the services with a `checkRequest()` that nothing calls: their module does not declare them as filters, and
   * they did not register themselves
   *
   * A service whose `getCapabilities()` removes the filter its module declares is disabled on purpose: it is not one.
   * @param services - initialized services
   * @returns the ignored services
   */
  getIgnoredFilters(services: Iterable<Service>): Service[] {
    const registered: unknown[] = [...this._requestFilters, ...this._requestCORSFilters];
    return [...services].filter(service => {
      const candidate = service as any;
      // A router has a `checkRequest()` too, the one that runs the filters
      if (typeof candidate?.checkRequest !== "function" || typeof candidate.registerRequestFilter === "function") {
        return false;
      }
      const declared = service.getDeclaredCapabilities();
      return !declared.includes("request-filter") && !declared.includes("cors-filter") && !registered.includes(service);
    });
  }

  /**
   * Auto-discover routes declared with `@Route` (or the legacy
   * `constructor.routes` bucket) on each service, and register them with the
   * router. Called once from `Core.init()` after all services have resolved —
   * services don't have to push their own routes anymore.
   *
   * @param services - iterable of initialized services to scan
   */
  discoverRoutes(services: Iterable<Service>): void {
    for (const service of services) {
      if (!service) continue;
      const legacy: Record<string, any[]> = (service.constructor as { routes?: Record<string, any[]> }).routes || {};
      const fromMetadata: Record<string, any[]> = getMetadata(service.constructor as any)?.["webda.route"] || {};
      const routes: Record<string, any[]> = { ...legacy };
      for (const path in fromMetadata) {
        routes[path] = [...(routes[path] || []), ...fromMetadata[path]];
      }
      for (const path in routes) {
        for (const route of routes[path]) {
          const executor = (service as any)[route.executor];
          if (typeof executor !== "function") {
            useLog("WARN", `@Route on ${service.getName()} references non-method ${route.executor}`);
            continue;
          }
          // The route keeps this address: a change of what gives it is not followed
          const finalUrl = Parameters.captured(() => (service as any).getUrl(path, route.methods));
          if (!finalUrl) continue;
          this.addRouteToRouter(finalUrl, {
            _method: executor.bind(service),
            executor: service.getName(),
            openapi: route.openapi,
            methods: route.methods
          });
        }
      }
    }
  }
}

import {
  createGatewayHttpContext,
  createSubnetChecker,
  emitCoreEvent,
  excerpt,
  GatewayServerParameters,
  HttpContext,
  normalizeIp,
  type ProxyTrust,
  type RequestConnection,
  runWithContext,
  Service,
  traceRequest,
  useCore,
  useRouter,
  WebContext,
  WebdaError
} from "@webda/core";
import type {
  APIGatewayEventRequestContext,
  APIGatewayProxyEvent,
  Context as LambdaContext,
  S3Event
} from "aws-lambda";
import { AsyncJobService } from "@webda/async";
import { useLog } from "@webda/workout";
import { stringifySetCookie } from "cookie";
import { isIP } from "node:net";
import { LAMBDA_JOB_METHOD, type LambdaCommandEvent } from "./lambdacaller.service.js";

/**
 * Handler for AWS Events definition
 *
 * Any service implementing these two methods receives the AWS events
 * that are not API Gateway requests
 */
export interface AWSEventsHandler {
  /**
   * Return true if event is handled
   * @param source - the event source (aws:s3, aws:sqs, ...)
   * @param events - the raw event
   */
  isAWSEventHandled(source: string, events: any): boolean;
  /**
   * Process the event
   * @param source - the event source (aws:s3, aws:sqs, ...)
   * @param events - the raw event
   */
  handleAWSEvent(source: string, events: any): Promise<void>;
}

/**
 * Result returned to the API Gateway
 */
export interface LambdaServerResult {
  /**
   * Headers
   */
  headers?: any;
  /**
   * Status code
   */
  statusCode?: number;
  /**
   * Multi value headers
   */
  multiValueHeaders?: any;
  /**
   * Body
   */
  body?: any;
  /**
   * Whether the body is the base64 form of a binary one
   */
  isBase64Encoded?: boolean;
}

/**
 * Value of `allowedLaunchServices` that lets whoever may invoke the function call any public method of any service
 */
export const LAUNCH_ANY_SERVICE = "unsafe-any-service";

/**
 * LambdaServer parameters
 */
export class LambdaServerParameters extends GatewayServerParameters {
  /**
   * Header to add to the response with the Lambda request id
   */
  lambdaRequestHeader?: string;
  /**
   * Set the Lambda callbackWaitsForEmptyEventLoop
   * @default false
   */
  waitForEmptyEventLoop?: boolean;
  /**
   * What a `command: "launch"` invocation may call: `"Service.method"`, or `"Service"` for all the public methods of a
   * service. Nothing by default.
   *
   * `"unsafe-any-service"` lets whoever may invoke the function call any public method of any service.
   */
  allowedLaunchServices?: string[] | "unsafe-any-service";

  /**
   * @override
   * @param params - raw parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.waitForEmptyEventLoop ??= false;
    return this;
  }
}

/**
 * The Lambda entrypoint for Webda
 *
 * This take the input coming from the API Gateway to transform it and analyse it with Webda
 * Once execution is done, it will format the result in a way that the API Gateway will output the result
 *
 * Other AWS events are dispatched to the services implementing {@link AWSEventsHandler}
 *
 * @WebdaModda
 */
export class LambdaServer<T extends LambdaServerParameters = LambdaServerParameters> extends Service<T> {
  /**
   * Handlers registered manually
   */
  _awsEventsHandlers: AWSEventsHandler[] = [];
  /**
   * Tells whether the peer of the gateway is one of the `trustedProxies`
   */
  protected isProxyTrusted!: ProxyTrust;

  /**
   * @override
   * @returns this
   */
  resolve(): this {
    super.resolve();
    this.isProxyTrusted = createSubnetChecker(this.parameters.trustedProxies);
    return this;
  }

  /**
   * @override
   * @returns this
   */
  async init(): Promise<this> {
    await super.init();
    const services = useCore().getServices();
    const jobs = Object.keys(services)
      .filter(name => services[name] instanceof AsyncJobService)
      .map(name => `${name}.${LAMBDA_JOB_METHOD}`);
    if (this.parameters.allowedLaunchServices === undefined && jobs.length > 0) {
      this.log(
        "WARN",
        `This function refuses the jobs of a LambdaCaller, of this application or of another one. If it runs some, set "allowedLaunchServices": ${JSON.stringify(jobs)} on the service "${this.getName()}", else set it to []`
      );
    }
    return this;
  }

  /**
   * Refuse a `launch` command that `allowedLaunchServices` does not allow
   * @param command - the command
   * @throws WebdaError.Forbidden, the value that would allow it is only in the log
   */
  protected async checkLaunch(command: LambdaCommandEvent): Promise<void> {
    const { service, method, args } = command;
    if (typeof service !== "string" || typeof method !== "string") {
      throw new WebdaError.Forbidden("The launch is not allowed");
    }
    const allowed = this.parameters.allowedLaunchServices;
    if (allowed === LAUNCH_ANY_SERVICE) return;
    const names = Array.isArray(allowed) ? allowed : [];
    const name = `${service}.${method}`;
    if (names.includes(service) || names.includes(name)) return;
    this.log(
      "ERROR",
      `The launch of ${excerpt(name)} is refused, to allow it set "allowedLaunchServices": ${JSON.stringify([...names, excerpt(name)])} on the service "${this.getName()}"`
    );
    const reason = `The launch of ${excerpt(name)} is not allowed`;
    const jobs = this.getLaunchedService(service);
    if (method === LAMBDA_JOB_METHOD && jobs instanceof AsyncJobService) {
      await jobs.refuseJob(args?.[0], reason);
    }
    throw new WebdaError.Forbidden(reason);
  }

  /**
   * Get the service of a `launch` command
   * @param name - its name
   * @returns the service, undefined if there is none
   */
  protected getLaunchedService(name: string): any {
    const services = useCore().getServices();
    return Object.prototype.hasOwnProperty.call(services, name) ? services[name] : undefined;
  }

  /**
   * Register a service to handle AWS Events
   *
   * Services implementing {@link AWSEventsHandler} are discovered automatically
   * @param service - the handler
   */
  registerAWSEventsHandler(service: AWSEventsHandler) {
    if (this._awsEventsHandlers.indexOf(service) < 0) {
      this._awsEventsHandlers.push(service);
    }
  }

  /**
   * Return all the AWS events handlers: the registered ones and the services implementing the interface
   * @returns the handlers
   */
  getAWSEventsHandlers(): AWSEventsHandler[] {
    const handlers = [...this._awsEventsHandlers];
    for (const service of Object.values(useCore()?.getServices() ?? {})) {
      const handler = service as unknown as AWSEventsHandler;
      if (
        typeof handler?.isAWSEventHandled === "function" &&
        typeof handler?.handleAWSEvent === "function" &&
        !handlers.includes(handler)
      ) {
        handlers.push(handler);
      }
    }
    return handlers;
  }

  /**
   * Dispatch an event to the handlers
   * @param source - the event source
   * @param events - the raw event
   */
  private async handleAWSEvent(source: string, events: any) {
    for (const handler of this.getAWSEventsHandlers()) {
      if (handler.isAWSEventHandled(source, events)) {
        await handler.handleAWSEvent(source, events);
      }
    }
  }

  /**
   * Analyse events to try to find its type
   * @param events - the raw event
   * @returns true if the event was an AWS event
   */
  async handleAWSEvents(events: any): Promise<boolean> {
    if (events.Records) {
      await this.handleAWSEvent(events.Records[0].eventSource || events.Records[0].EventSource, <S3Event>events);
      return true;
    } else if (events.invocationId && events.records) {
      await this.handleAWSEvent("aws:kinesis", events);
      return true;
    } else if (events["detail-type"] && events.detail && events.resources) {
      await this.handleAWSEvent("aws:scheduled-event", events);
      return true;
    } else if (events.awslogs) {
      await this.handleAWSEvent("aws:cloudwatch-logs", events);
      return true;
    } else if (events["CodePipeline.job"]) {
      await this.handleAWSEvent("aws:codepipeline", events);
      return true;
    } else if (events.identityPoolId) {
      await this.handleAWSEvent("aws:cognito", events);
      return true;
    } else if (events.configRuleId) {
      await this.handleAWSEvent("aws:config", events);
      return true;
    } else if (events.jobDefinition || events.jobId) {
      await this.handleAWSEvent("aws:batch", events);
      return true;
    }
    return false;
  }

  /**
   * Execute a `launch` command: call a method on a service
   * @param commandEvent - the command
   * @throws WebdaError.Forbidden when it is not allowed, WebdaError.NotFound without such a method: the invocation fails
   */
  protected async handleLaunch(commandEvent: LambdaCommandEvent) {
    await this.checkLaunch(commandEvent);
    const { service: name, method, args } = commandEvent;
    if (
      method.startsWith("_") ||
      ["constructor", "init", "resolve", "reinit", "stop", "destroy", "prototype"].includes(method)
    ) {
      throw new WebdaError.Forbidden(`The launch of the method ${excerpt(method)} is not allowed`);
    }
    const service = this.getLaunchedService(name);
    if (typeof service?.[method] !== "function") {
      throw new WebdaError.NotFound(`The launch found no method ${excerpt(`${name}.${method}`)}`);
    }
    // The arguments can hold the secret of a job
    this.log("INFO", "Executing", method, "on", name);
    await service[method](...(args || []));
    this.log("INFO", "Finished");
  }

  /**
   * Handle a Lambda invocation
   *
   * Dispatch AWS events, `launch` commands or API Gateway requests
   *
   * @param sourceEvent - the Lambda event
   * @param context - the Lambda context
   * @returns the API Gateway result for HTTP requests
   */
  async handleRequest(sourceEvent: any, context: LambdaContext): Promise<LambdaServerResult | undefined> {
    // Handle AWS event
    if (await this.handleAWSEvents(sourceEvent)) {
      this.log("INFO", "Handled AWS event", sourceEvent);
      return;
    }
    // Manual launch of webda (never from an API Gateway HTTP event)
    if (
      !sourceEvent.httpMethod &&
      !sourceEvent.requestContext &&
      sourceEvent.command === "launch" &&
      sourceEvent.service &&
      sourceEvent.method
    ) {
      await this.handleLaunch(sourceEvent);
      return;
    }

    if (!sourceEvent.httpMethod && typeof sourceEvent.path !== "string") {
      return this.refuseEvent(sourceEvent);
    }

    const event: APIGatewayProxyEvent = <APIGatewayProxyEvent>sourceEvent;
    if (context) {
      context.callbackWaitsForEmptyEventLoop = this.parameters.waitForEmptyEventLoop;
    }

    const headers = this.lowercaseHeaders(event.multiValueHeaders || event.headers || {});
    const method = event.httpMethod || "GET";
    let resourcePath = event.path || "/";
    // Rebuild query string: a load balancer gives it as it was sent, still encoded
    const encode = this.isLoadBalancerEvent(event) ? String : encodeURIComponent;
    const query = event.multiValueQueryStringParameters ?? event.queryStringParameters ?? {};
    const search = Object.entries(query)
      .flatMap(([name, value]) => [value].flat().map(v => `${encode(name)}=${encode(String(v))}`))
      .join("&");
    if (search) {
      resourcePath += `?${search}`;
    }
    this.log("INFO", method, event.path);
    let httpContext: HttpContext;
    try {
      httpContext = this.createHttpContext(event, method, resourcePath, headers);
    } catch (err) {
      if (err instanceof WebdaError.BadRequest) {
        return { statusCode: err.getResponseCode(), headers: {} };
      }
      throw err;
    }
    const scheme = httpContext.getProtocol() === "https:" ? "https" : "http";
    // API Gateway stage or custom domain base path: the router matches on the uri relative to it
    this.computePrefix(event, httpContext);
    if (["PUT", "PATCH", "POST", "DELETE"].includes(method)) {
      const body = event.isBase64Encoded && event.body ? Buffer.from(event.body, "base64") : event.body;
      httpContext.setBody(body ?? undefined, { limit: this.parameters.requestLimit });
    }
    const ctx = new WebContext(httpContext);
    await ctx.init();
    await emitCoreEvent("Webda.NewContext", { context: ctx, info: { http: httpContext } });

    await traceRequest(
      {
        protocol: "http",
        method,
        path: event.path || "/",
        scheme,
        protocolVersion: this.getProtocolVersion(event),
        headers,
        clientIp: httpContext.getClientIp()
      },
      async handle => {
        await runWithContext(ctx, async () => {
          emitCoreEvent("Webda.Request", { context: ctx });
          if (this.parameters.lambdaRequestHeader && context?.awsRequestId) {
            ctx.setHeader(this.parameters.lambdaRequestHeader, context.awsRequestId);
          }
          const origin = headers.origin;
          try {
            // Set predefined headers for CORS
            if (origin) {
              if (!(await useRouter()["checkCORSRequest"](ctx))) {
                // Prevent CSRF
                this.log("INFO", "CSRF denied from", origin);
                ctx.statusCode = 401;
                ctx.setHeader("Vary", "Origin");
                return;
              }
              // Access-Control-Allow-Origin/-Credentials are set by the Router
            }
            if (scheme === "https") {
              // Add the HSTS header
              ctx.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
            }
            if (method === "OPTIONS" && origin) {
              // Might want to customize this one
              ctx.setHeader("Access-Control-Max-Age", 3600);
              // Echo the requested headers and add the Router ones (Router.getCorsAllowedHeaders)
              const router = useRouter();
              ctx.setHeader(
                "Access-Control-Allow-Headers",
                router.mergeHeaderNames(
                  headers["access-control-request-headers"] || "content-type",
                  router.getCorsAllowedHeaders()
                )
              );
            }
            await useRouter().execute(ctx);
          } catch (err) {
            if (typeof err === "number") {
              ctx.statusCode = err;
            } else if (WebdaError.isHttpError(err)) {
              this.log("DEBUG", "Sending error", err.message);
              ctx.statusCode = err.getResponseCode();
              // Handle redirect
              if (err instanceof WebdaError.Redirect) {
                ctx.setHeader("Location", err.location);
              }
            } else {
              this.log("ERROR", err);
              ctx.statusCode = 500;
            }
          }
          emitCoreEvent("Webda.Result", { context: ctx });
        });
        try {
          handle.setStatus(ctx.getResponseCode());
        } catch (err) {
          useLog("WARN", "Request tracer failed to record the status", err);
        }
      }
    );
    const result = await this.handleLambdaReturn(ctx);
    if (this.isLoadBalancerEvent(event) && !event.headers) {
      // It only reads the lists of values in the answer to a request it sent with lists of values
      for (const [name, value] of Object.entries(result.headers)) {
        const values = [value].flat().map(String);
        if (name.toLowerCase() === "set-cookie") result.multiValueHeaders["Set-Cookie"].push(...values);
        else result.multiValueHeaders[name] = values;
      }
    }
    return result;
  }

  /**
   * Tells whether a request comes from an application load balancer
   * @param event - the event
   * @returns true for a load balancer, false for an API Gateway
   */
  protected isLoadBalancerEvent(event: APIGatewayProxyEvent): boolean {
    return Boolean((event.requestContext as { elb?: unknown } | undefined)?.elb);
  }

  /**
   * Refuse an event that is neither handled nor a request in the payload format 1.0
   * @param event - the event
   * @returns a 501 for a request in another format: payload format 2.0 (HTTP API, function URL) or WebSocket API
   * @throws Error when it is not a request
   */
  protected refuseEvent(event: any): LambdaServerResult {
    if (!event.requestContext) {
      throw new Error("The event is not a request, a command or an event of a known source");
    }
    this.log(
      "ERROR",
      "Only the requests in the payload format 1.0 are supported: set it on the integration of the HTTP API"
    );
    return { statusCode: 501, headers: {} };
  }

  /**
   * Read the headers of an API Gateway or load balancer event
   * @param headers - the event headers: a value, or a list of values, per name
   * @returns the headers with lowercase names, the values of a repeated one joined as Node.js does
   */
  protected lowercaseHeaders(
    headers: APIGatewayProxyEvent["headers"] | APIGatewayProxyEvent["multiValueHeaders"]
  ): Record<string, string | undefined> {
    const result: Record<string, string | undefined> = {};
    for (const [header, value] of Object.entries(headers)) {
      const name = header.toLowerCase();
      result[name] = Array.isArray(value) ? value.join(name === "cookie" ? "; " : ", ") : value;
    }
    return result;
  }

  /**
   * Get the HTTP version of the API Gateway request
   * @param event - the API Gateway event
   * @returns "1.1" or "2" or undefined if unknown
   */
  protected getProtocolVersion(event: APIGatewayProxyEvent): string | undefined {
    const version = event.requestContext?.protocol;
    return typeof version === "string" ? version.replace(/^HTTP\//i, "") || undefined : undefined;
  }

  /**
   * What the platform says of a request
   *
   * The API Gateway only serves HTTPS and gives the domain and the client address in the `requestContext`. A load
   * balancer has no such fields: it writes the scheme, the port and the address of its peer in the headers, after
   * what the client may have sent.
   * @param event - the API Gateway or load balancer event
   * @param headers - its headers, with lowercase names
   * @returns the peer, scheme, host and port of the request
   */
  protected getConnection(event: APIGatewayProxyEvent, headers: Record<string, string | undefined>): RequestConnection {
    const context = event.requestContext as Partial<APIGatewayEventRequestContext> | undefined;
    const address = (value: string | undefined) => (isIP(normalizeIp(value) ?? "") ? normalizeIp(value) : undefined);
    if (!this.isLoadBalancerEvent(event)) {
      return {
        peer: address(context?.identity?.sourceIp),
        scheme: "https",
        host: context?.domainName || headers.host,
        port: 443
      };
    }
    const last = (name: string) => headers[name]?.split(",").pop()!.trim();
    const scheme = last("x-forwarded-proto") === "http" ? "http" : "https";
    return {
      peer: address(last("x-forwarded-for")),
      scheme,
      host: headers.host,
      port: Number(last("x-forwarded-port")) || (scheme === "http" ? 80 : 443)
    };
  }

  /**
   * Create the HttpContext of an event, without its body
   * @param event - the API Gateway or load balancer event
   * @param method - the method of the request
   * @param uri - its path and query string
   * @param headers - its headers, with lowercase names
   * @returns the context
   * @throws WebdaError.BadRequest when its host is malformed
   */
  protected createHttpContext(
    event: APIGatewayProxyEvent,
    method: string,
    uri: string,
    headers: Record<string, string | undefined>
  ): HttpContext {
    const { hostHeader, schemeHeader } = this.parameters;
    return createGatewayHttpContext(
      { connection: this.getConnection(event, headers), method, uri, headers },
      { isTrusted: this.isProxyTrusted, hostHeader, schemeHeader }
    );
  }

  /**
   * Based on API Gateway event compute the prefix if any
   * @param event - the API Gateway event
   * @returns the prefix or an empty string
   */
  getPrefix(event: any): string {
    if (event.resource && event.path !== event.resource) {
      let relativeUri = event.resource;
      for (const j in event.pathParameters) {
        relativeUri = relativeUri.replace(new RegExp(`\\{${j}\\+?\\}`), event.pathParameters[j]);
      }
      if (relativeUri !== event.path && event.path.endsWith(relativeUri)) {
        return event.path.substring(0, event.path.length - relativeUri.length);
      }
    }
    return "";
  }

  /**
   * Based on API Gateway event set the prefix on the http context if any
   * @param event - the API Gateway event
   * @param httpContext - the context to update
   */
  computePrefix(event: any, httpContext: HttpContext) {
    const prefix = this.getPrefix(event);
    if (prefix) {
      httpContext.setPrefix(prefix);
    }
  }

  /**
   * End the context and build the API Gateway result from it
   * @param context - the web context
   * @returns the API Gateway result
   */
  async handleLambdaReturn(context: WebContext): Promise<LambdaServerResult> {
    // Ending the context flushes (and resets) the headers
    const headers = { ...(context.getResponseHeaders() || {}) };
    await context.end();
    const result: LambdaServerResult = {
      headers: { ...headers, ...(context.getResponseHeaders() || {}) },
      statusCode: context.getResponseCode(),
      multiValueHeaders: { "Set-Cookie": [] }
    };
    const cookies = context.getResponseCookies();
    for (const i in cookies) {
      result.multiValueHeaders["Set-Cookie"].push(
        stringifySetCookie({ ...(cookies[i].options || {}), name: cookies[i].name, value: cookies[i].value })
      );
    }
    const body = context.getResponseBody();
    if (body !== undefined && body !== false && body !== "") {
      if (Buffer.isBuffer(body)) {
        result.body = body.toString("base64");
        result.isBase64Encoded = true;
      } else {
        result.body = body.toString();
      }
    }
    return result;
  }
}

export default LambdaServer;

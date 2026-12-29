import * as http from "http";
import { createHash, timingSafeEqual } from "node:crypto";
import { collectDefaultMetrics, Counter, Gauge, Histogram, register } from "prom-client";
import { Service } from "./service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { useCoreEvents } from "../events/events.js";
import { useDynamicService } from "../core/hooks.js";
import { WebContext } from "../contexts/webcontext.js";
import { createSubnetChecker, normalizeIp } from "./subnetchecker.js";
import * as WebdaError from "../errors/errors.js";

/**
 * Prometheus extension interface
 */
interface PrometheusExtension {
  /**
   * Timer
   */
  timer: (labels?: Partial<Record<string, string | number>> | undefined) => number;
  /**
   * Template of the route the router matched, e.g. `/tasks/{uuid}`
   */
  route?: string;
}

/**
 * Networks a scraper is expected in: loopback, private, shared (RFC 6598, used by some cluster networks) and
 * link-local addresses
 */
export const PRIVATE_NETWORKS = [
  "127.0.0.0/8",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "169.254.0.0/16",
  "::1/128",
  "fc00::/7",
  "fe80::/10"
];

/**
 * `handler` label of a request no route matched
 */
export const UNMATCHED_HANDLER = "unmatched";

const KNOWN_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/**
 * Labels of a request: each one takes its values in a fixed set, whatever the client sends
 *
 * @param route - the template of the matched route, undefined when no route matched
 * @param method - the request method
 * @param status - the response status code
 * @returns the labels
 */
export function getRequestLabels(
  route: string | undefined,
  method: string,
  status: number
): { handler: string; method: string; statuscode: number | string } {
  const verb = String(method).toUpperCase();
  return {
    handler: route || UNMATCHED_HANDLER,
    method: KNOWN_METHODS.has(verb) ? verb : "_OTHER",
    statuscode: Number.isInteger(status) && status >= 100 && status <= 599 ? status : "invalid"
  };
}

/**
 * Tell whether the transport of a request reports its end with `Webda.Result`
 *
 * A WebSocket upgrade and a gRPC call only emit `Webda.Request`. Their context has no HTTP response, while the one of
 * the HTTP server has: the headers of a request it answers change nothing.
 * @param context - the context of the request
 * @returns true when a `Webda.Result` follows
 */
function hasResult(context: WebContext): boolean {
  if (typeof (context._stream as any)?.writeHead === "function") {
    return true;
  }
  const { upgrade, "content-type": contentType } = context.getHttpContext().getHeaders();
  return !/^websocket$/i.test(upgrade ?? "") && !/^application\/grpc/i.test(contentType ?? "");
}

/** Parameters for the Prometheus metrics endpoint service */
export class PrometheusParameters extends ServiceParameters {
  /**
   * If defined will launch another http server to serve the scaper
   */
  portNumber?: number;
  /**
   * If defined along with portNumber used to bind specific address
   * for dedicated http server
   */
  bind?: string;
  /**
   * URL
   * @default "/metrics"
   */
  declare url?: string;
  /**
   * Include NodeJS engine metrics
   *
   * @default true
   */
  includeNodeMetrics: boolean;
  /**
   * Include request served by Webda
   *
   * It should generate common http_* metrics
   * @default true
   */
  includeRequestMetrics: boolean;
  /**
   * Partition the histograms with the request labels (`handler`, `method`, `statuscode`)
   *
   * The `handler` label is the template of the matched route (`/tasks/{uuid}`), or `unmatched`
   */
  partitionHistogram?: boolean;
  /**
   * Networks (CIDR or address) the metrics are served to, on the application port and on the dedicated one
   *
   * A string is a comma-separated list. An invalid network refuses the start.
   *
   * The address is the client address of the request (the socket peer, or the client reported by a trusted proxy)
   * @default loopback, private, shared and link-local networks
   */
  allowedSubnets?: string[];
  /**
   * If defined, the scraper must send it as `Authorization: Bearer <token>`, in addition to the network check
   */
  token?: string;
  /**
   * Labels to add
   */
  labels?: { [key: string]: string };

  /**
   * Prefix to add to metrics
   */
  prefix?: string;

  /**
   * Load parameters with defaults for metrics URL, labels, and feature flags
   * @param params - the service parameters
   * @returns this for chaining
   */
  load(params: any = {}): this {
    super.load(params);
    this.url ??= "/metrics";
    this.labels ??= {};
    this.includeNodeMetrics ??= true;
    this.includeRequestMetrics ??= true;
    this.prefix ??= "";
    this.allowedSubnets ??= PRIVATE_NETWORKS;
    if (typeof this.allowedSubnets === "string") {
      this.allowedSubnets = (<string>this.allowedSubnets)
        .split(",")
        .map(n => n.trim())
        .filter(n => n !== "");
    }
    return this;
  }
}

/**
 * This service expose metrics to Prometheus
 *
 * It can use the same server or a dedicated http server
 * We do not currently support push-gateway
 *
 * @WebdaModda
 */
export class PrometheusService<T extends PrometheusParameters = PrometheusParameters> extends Service<T> {
  /**
   * Metrics registered
   */
  private static nodeMetricsRegistered = false;

  /**
   * Metrics
   */
  declare metrics: {
    http_request_total: Counter;
    http_request_in_flight: Gauge;
    http_request_duration_milliseconds: Histogram;
    http_request_sizes: Histogram;
    http_response_sizes: Histogram;
  };

  /**
   * If we expose prometheus on another port
   */
  http?: http.Server;

  /**
   * Release the request listeners: they are registered again when the parameters change
   */
  protected unsubscribe: (() => void)[] = [];

  /**
   * Matcher of the allowed networks
   */
  private isAllowedNetwork: (ip: string) => boolean;

  /**
   * @override
   */
  initMetrics(): void {
    // observeRequests() creates them when a change asks for them: this is not what the service keeps from its start
    if (ServiceParameters.untracked(() => this.parameters.includeRequestMetrics)) {
      this.metrics = {
        http_request_total:
          <Counter>register.getSingleMetric(`${this.parameters.prefix}http_request_total`) ||
          new Counter({
            name: `${this.parameters.prefix}http_request_total`,
            help: "Requests served, by route template, method and status code",
            labelNames: ["method", "statuscode", "handler"]
          }),
        http_request_in_flight:
          <Gauge>register.getSingleMetric(`${this.parameters.prefix}http_request_in_flight`) ||
          new Gauge({
            name: `${this.parameters.prefix}http_request_in_flight`,
            help: "HTTP requests being served, without the WebSocket connections and the gRPC calls"
          }),
        http_request_duration_milliseconds:
          <Histogram>register.getSingleMetric(`${this.parameters.prefix}http_request_duration_milliseconds`) ||
          new Histogram({
            name: `${this.parameters.prefix}http_request_duration_milliseconds`,
            labelNames: ["method", "statuscode", "handler"],
            help: "Request duration"
          }),
        http_request_sizes:
          <Histogram>register.getSingleMetric(`${this.parameters.prefix}http_request_sizes`) ||
          new Histogram({
            name: `${this.parameters.prefix}http_request_sizes`,
            labelNames: ["method", "statuscode", "handler"],
            help: "Request body size in bytes"
          }),
        http_response_sizes:
          <Histogram>register.getSingleMetric(`${this.parameters.prefix}http_response_sizes`) ||
          new Histogram({
            name: `${this.parameters.prefix}http_response_sizes`,
            labelNames: ["method", "statuscode", "handler"],
            help: "Response body size in bytes"
          })
      };
    }
    if (this.parameters.includeNodeMetrics && !PrometheusService.nodeMetricsRegistered) {
      PrometheusService.nodeMetricsRegistered = true;
      collectDefaultMetrics({
        register,
        labels: this.parameters.labels,
        prefix: this.parameters.prefix
      });
    }
  }

  /**
   * Close the http server if exists
   */
  async stop(): Promise<void> {
    this.http?.close();
    this.http = undefined;
    this.unsubscribe.splice(0).forEach(off => off());
  }

  /**
   * Build the matcher of the allowed networks
   *
   * @param subnets - the networks
   * @returns a function telling if an address is in one of them
   * @throws Error when a network is invalid
   */
  protected createNetworkChecker(subnets: string[]): (ip: string) => boolean {
    for (const network of subnets) {
      try {
        createSubnetChecker([network]);
      } catch (err) {
        throw new Error(
          `${this.getName()}: allowedSubnets has an invalid network "${network}": use a CIDR or an IP address`,
          { cause: err }
        );
      }
    }
    return createSubnetChecker(subnets);
  }

  /**
   * Tell whether a scraper may read the metrics
   *
   * @param clientIp - the client address of the request
   * @param authorization - its `Authorization` header
   * @returns true when the address is in `allowedSubnets` and, with a `token`, the header carries it
   */
  isScraperAllowed(clientIp: string | undefined, authorization?: string): boolean {
    const { token } = this.parameters;
    if (!clientIp || !this.isAllowedNetwork(normalizeIp(clientIp))) {
      return false;
    }
    if (!token) {
      return true;
    }
    const digest = (value: string) => createHash("sha256").update(value).digest();
    return timingSafeEqual(digest(authorization ?? ""), digest(`Bearer ${token}`));
  }

  /**
   * Answer a request on the dedicated port
   *
   * @param req - the request
   * @param res - the response
   */
  protected async serveDedicated(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      if (req.method !== "GET" || req.url !== this.parameters.url) {
        res.writeHead(404);
      } else if (!this.isScraperAllowed(req.socket.remoteAddress, req.headers.authorization)) {
        res.writeHead(403);
      } else {
        const metrics = await register.metrics();
        res.writeHead(200, { "Content-Type": register.contentType });
        res.write(metrics);
      }
    } catch (err) {
      this.log("ERROR", "Cannot serve the metrics", err);
      if (!res.headersSent) {
        res.writeHead(500);
      }
    }
    res.end();
  }

  /**
   * Record a served request
   *
   * @param context - the context of the request
   */
  protected recordRequest(context: WebContext): void {
    const extension = context.getExtension<PrometheusExtension>("prometheus");
    if (!extension) {
      return;
    }
    const httpContext = context.getHttpContext();
    const labels = getRequestLabels(extension.route, httpContext.getMethod(), context.statusCode);
    const histogramLabels = this.parameters.partitionHistogram ? labels : {};
    extension.timer(histogramLabels);
    this.metrics.http_request_total.inc(labels, 1);
    if (["PUT", "POST", "PATCH"].includes(labels.method)) {
      this.metrics.http_request_sizes.observe(
        histogramLabels,
        Number.parseInt(<string>httpContext.getHeaders()["content-length"]) || 0
      );
      const headers = context.getResponseHeaders();
      const declared = Number.parseInt(String(headers["content-length"] ?? headers["Content-Length"]));
      this.metrics.http_response_sizes.observe(
        histogramLabels,
        Number.isNaN(declared) ? Buffer.byteLength(String(context.getOutput() ?? "")) : declared
      );
    }
    this.metrics.http_request_in_flight.dec();
  }

  /**
   * Resolve operation
   * @returns the result
   */
  resolve() {
    super.resolve();
    this.parameters.with(({ labels }) => register.setDefaultLabels(labels));
    this.parameters.with(({ allowedSubnets }) => {
      this.isAllowedNetwork = this.createNetworkChecker(allowedSubnets!);
    });
    this.parameters.with(parameters => this.observeRequests(parameters));
    return this;
  }

  /**
   * Serve the metrics
   * @returns this
   */
  async init(): Promise<this> {
    await super.init();
    await this.parameters.with(parameters => this.expose(parameters));
    return this;
  }

  /**
   * Serve the metrics on the dedicated port, or on a route of the application
   * @param parameters - the service parameters
   * @returns what stops serving them
   */
  protected async expose(parameters: T): Promise<() => void> {
    const { portNumber, bind } = parameters;
    const url = parameters.url || "/metrics";
    if (!portNumber) {
      this.addRoute(url, ["GET"], this.serveMetrics);
      return () => {
        const router = useDynamicService<any>("Router");
        (router?.getRoutes()[router.getFinalUrl(url)] ?? [])
          .filter((route: { executor: string }) => route.executor === this.getName())
          .forEach((route: object) => router.removeRoute(url, route));
      };
    }
    this.log("INFO", `Listening for prometheus scraper on ${bind || ""}:${portNumber}`);
    const server = http.createServer((req, res) => this.serveDedicated(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject).listen(portNumber, bind, resolve);
    });
    this.http = server;
    return () => {
      server.close();
      server.closeAllConnections();
      if (this.http === server) this.http = undefined;
    };
  }

  /**
   * Record the requests, when the parameters ask for it
   * @param parameters - the service parameters
   */
  protected observeRequests(parameters: T): void {
    const { includeRequestMetrics, url } = parameters;
    this.unsubscribe.splice(0).forEach(off => off());
    // Only register on events if we need to get metrics
    if (!includeRequestMetrics) {
      return;
    }
    if (!this.metrics?.http_request_total) {
      this.initMetrics();
    }
    const on: typeof useCoreEvents = (event, listener) => {
      const off = useCoreEvents(event, listener);
      this.unsubscribe.push(off);
      return off;
    };
    on("Webda.Request", ({ context }) => {
      if (context.getHttpContext().getRelativeUri() === url || !hasResult(<WebContext>context)) {
        return;
      }
      this.metrics.http_request_in_flight.inc();
      context.setExtension("prometheus", <PrometheusExtension>{
        timer: this.metrics.http_request_duration_milliseconds.startTimer()
      });
    });
    // The label is the template the router matched, never the path the client sent: the number of series
    // stays the number of routes
    on("Webda.UpdateContextRoute", ({ context, route }) => {
      const extension = context.getExtension<PrometheusExtension>("prometheus");
      if (extension) {
        extension.route = route;
      }
    });
    on("Webda.Result", ({ context }) => this.recordRequest(<WebContext>context));
  }

  /**
   * Serve the metrics in a webda context
   * @param ctx - the operation context
   */
  async serveMetrics(ctx: WebContext) {
    const httpContext = ctx.getHttpContext();
    if (!this.isScraperAllowed(httpContext.getClientIp(), httpContext.getUniqueHeader("authorization"))) {
      throw new WebdaError.Forbidden("Metrics are not served to this client");
    }
    ctx.write(await register.metrics());
  }
}

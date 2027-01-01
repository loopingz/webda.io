import { DiagLogLevel, context, diag, metrics, propagation, trace } from "@opentelemetry/api";
import { Logger as OtelLibLogger, logs } from "@opentelemetry/api-logs";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import type { Instrumentation } from "@opentelemetry/instrumentation";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-grpc";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchLogRecordProcessor,
  LogRecordExporter,
  type LogRecordProcessor,
  LoggerProvider
} from "@opentelemetry/sdk-logs";
import { ConsoleMetricExporter, type MetricReader, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { NodeSDK } from "@opentelemetry/sdk-node";
import * as tracing from "@opentelemetry/sdk-trace";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";
import {
  type Context,
  Operation,
  SecretString,
  Service,
  ServiceParameters,
  WebContext,
  WebdaError,
  registerRequestTracer,
  useApplication,
  createSubnetChecker,
  useContext,
  useCore,
  useCrypto,
  useRequestTracer,
  useRouter
} from "@webda/core";
import { randomUUID } from "node:crypto";
import { WorkerLogger, WorkerMessage, WorkerOutput } from "@webda/workout";
import { ForceableRootSampler, OtelRequestTracer, SessionIdSpanProcessor } from "./request-tracer.js";

/**
 * Audience of the web tracing tokens: a token of another audience is never accepted
 */
const TRACE_TOKEN_AUDIENCE = "webda-trace";

/**
 * Accepted shape of a web tracing session id: it is propagated in the `baggage` header and set as a span attribute
 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Forward WorkerOutput log messages to an OpenTelemetry logger
 */
export class OtelLogger extends WorkerLogger {
  /**
   * Create a new OtelLogger instance
   * @param logger - the OpenTelemetry logger to emit to
   * @param output - the WorkerOutput to listen to
   */
  constructor(
    protected logger: OtelLibLogger,
    output: WorkerOutput
  ) {
    super(output);
  }

  /**
   * Emit log messages as OpenTelemetry log records
   * @param msg - the worker message
   */
  onMessage(msg: WorkerMessage) {
    if (msg.type !== "log" || !msg.log) {
      return;
    }
    this.logger.emit({
      severityText: msg.log.level,
      // An object can write in `toString` what its properties do not show
      body: msg.log.redact(msg.log.args.map(OtelLogger.toText).join(" "))
    });
  }

  /**
   * Write an argument of a log record as text
   * @param arg - the argument
   * @returns its string form, its type if it has none
   */
  static toText(arg: unknown): string {
    try {
      return String(arg ?? "");
    } catch {
      return Object.prototype.toString.call(arg);
    }
  }
}

/**
 * OpenTelemetry service parameters
 */
export class OtelServiceParameters extends ServiceParameters {
  /**
   * Trace export configuration
   * @default {"type":"otlp","enable":true,"sampling":0.01}
   */
  traceExporter: {
    type: "console" | "otlp";
    /**
     * Allow to disable the trace exporter
     * @default true
     */
    enable?: boolean;
    /**
     * Between 0.0 and 1.0
     *
     * @default 0.01
     */
    sampling: number;
  };
  /**
   * Metric exporter
   */
  metricExporter?: {
    type: "console" | "otlp";
    /**
     * Allow to disable the metric exporter
     * @default true
     */
    enable?: boolean;
  };
  /**
   * Logger export
   * If empty it is disabled
   *
   * Values (url, headers...) can be encrypted with `webda config encrypt`
   */
  loggerExporter?: {
    /**
     * Allow to disable the logger
     * @default true
     */
    enable?: boolean;
    type?: "otlp";
    /**
     * Can be encrypted with `webda config encrypt` (when it holds credentials)
     *
     * @default http://localhost:4317
     */
    url?: string | SecretString;
  };
  /**
   * Diagnostic
   * @default NONE
   */
  diagnostic?: "NONE" | "ERROR" | "WARN" | "INFO" | "DEBUG" | "TRACE" | "ALL";
  /**
   * Service name reported to OpenTelemetry, default to the package name
   */
  name?: string;
  /**
   * On-demand web tracing: an authorized user gets a short-lived token, the browser sends it as
   * `X-Webda-Trace` to have its `traceparent` and `baggage` honored
   */
  webTracing?: {
    /**
     * Emails allowed to enable web tracing, as regular expressions matching the whole email
     * (`"*"` means any authenticated user). Empty or missing means nobody.
     */
    allowedEmails?: string[];
    /**
     * Token lifetime in seconds
     *
     * @default 900
     */
    duration?: number;
  };
  /**
   * Sources (IP or CIDR) whose `traceparent` and `baggage` are always honored
   *
   * @default []
   */
  trustedTraceSources?: string[];

  /**
   * Apply default values
   * @param params - the service parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.traceExporter ??= {
      type: "otlp",
      enable: true,
      sampling: 0.01
    };
    this.traceExporter.sampling ??= 0.01;
    this.metricExporter ??= {
      type: "otlp",
      enable: true
    };
    this.loggerExporter ??= {
      enable: true,
      type: "otlp",
      url: "http://localhost:4317"
    };
    this.webTracing ??= {};
    this.webTracing.allowedEmails ??= [];
    this.webTracing.duration ??= 900;
    return this;
  }
}

/**
 * Otel Service
 *
 * Start the OpenTelemetry NodeSDK, forward the logs and add a span
 * for each request (see {@link OtelRequestTracer}) and each service method call
 *
 * @WebdaModda
 */
export class OtelService<T extends OtelServiceParameters = OtelServiceParameters> extends Service<T> {
  /**
   * SDK
   */
  sdk?: NodeSDK;
  /**
   * Stubs
   */
  stubs?: Map<
    object,
    {
      [key: string]: Function;
    }
  >;
  /**
   * OTEL logger
   */
  otelLogger?: OtelLogger;
  /**
   * Logger exporter
   */
  loggerExporter?: LogRecordExporter;
  /**
   * Logger provider
   */
  loggerProvider?: LoggerProvider;
  /**
   * Request tracer
   */
  requestTracer?: OtelRequestTracer;
  /**
   * Instrumentations
   */
  instrumentations?: Instrumentation[];

  /**
   * Tells whether an address is one of `trustedTraceSources`
   */
  isTrustedSource: (ip: string) => boolean;

  /**
   * Stop otlp
   */
  async stop() {
    await Promise.all([super.stop(), this.stopSdk()]);
  }

  /**
   * Get diag level based on parameters
   * @param params - the service parameters
   * @returns the OpenTelemetry diagnostic level
   */
  getDiagLevel(params: OtelServiceParameters = this.parameters) {
    let diagLevel = DiagLogLevel.NONE;
    if (params.diagnostic === "DEBUG") {
      diagLevel = DiagLogLevel.DEBUG;
    } else if (params.diagnostic === "ERROR") {
      diagLevel = DiagLogLevel.ERROR;
    } else if (params.diagnostic === "INFO") {
      diagLevel = DiagLogLevel.INFO;
    } else if (params.diagnostic === "TRACE") {
      diagLevel = DiagLogLevel.VERBOSE;
    } else if (params.diagnostic === "WARN") {
      diagLevel = DiagLogLevel.WARN;
    } else if (params.diagnostic === "ALL") {
      diagLevel = DiagLogLevel.ALL;
    }
    return diagLevel;
  }

  /**
   * Start the SDK as early as possible so instrumentations are in place: it is replaced by another one when a
   * parameter that it was created with changes
   * @returns this
   */
  resolve(): this {
    super.resolve();

    this.log("INFO", "Start otel");
    // Route OpenTelemetry diagnostics to our logger
    this.parameters.with(params => {
      diag.setLogger(
        {
          verbose: (message: string) => this.log("TRACE", message),
          debug: (message: string) => this.log("DEBUG", message),
          error: (message: string) => this.log("ERROR", message),
          warn: (message: string) => this.log("WARN", message),
          info: (message: string) => this.log("INFO", message)
        },
        { logLevel: this.getDiagLevel(params), suppressOverrideMessage: true }
      );
    });
    this.parameters.with(({ trustedTraceSources }) => {
      this.isTrustedSource = createSubnetChecker(trustedTraceSources ?? []);
    });
    this.parameters.with(params => {
      this.startSdk(params);
      return () => this.stopSdk().catch(err => this.log("ERROR", "Cannot stop the former OpenTelemetry SDK", err));
    });
    useRouter()?.addCorsAllowedHeaders("traceparent", "tracestate", "baggage", "X-Webda-Trace");
    return this;
  }

  /**
   * Start an SDK, the export of the logs and the tracing of the requests and of the services
   * @param params - the service parameters
   */
  protected startSdk(params: OtelServiceParameters): void {
    const pkgInfo = useApplication().getPackageDescription();
    const resource = resourceFromAttributes({
      [ATTR_SERVICE_NAME]: params.name || pkgInfo.name,
      [ATTR_SERVICE_VERSION]: pkgInfo.version
    });
    try {
      // Logger part
      if (params.loggerExporter?.enable !== false) {
        this.loggerExporter = new OTLPLogExporter(
          // Encrypted values are unwrapped to plain strings for the exporter
          SecretString.unwrap({ ...params.loggerExporter }) as any
        );
        this.loggerProvider = new LoggerProvider({
          resource,
          processors: [new BatchLogRecordProcessor({ exporter: this.loggerExporter })]
        });
        this.otelLogger = new OtelLogger(this.loggerProvider.getLogger("webda"), useApplication().getWorkerOutput());
      }
      // Webda starts the server spans itself, after deciding whether to trust the incoming trace context:
      // the instrumentations that would extract an untrusted context from an incoming request are disabled
      // (the outgoing HTTP requests are still instrumented, the Lambda server starts its own root span)
      this.instrumentations ??= getNodeAutoInstrumentations({
        "@opentelemetry/instrumentation-http": { disableIncomingRequestInstrumentation: true },
        "@opentelemetry/instrumentation-aws-lambda": { enabled: false }
      });
      // An SDK only enables the instrumentations that are disabled by their configuration
      this.instrumentations.forEach(instrumentation => instrumentation.enable());
      this.sdk = new NodeSDK({
        resource,
        spanProcessors: this.getSpanProcessors(params),
        // Honor the sampling decision of a (verified) remote parent, sample the roots by ratio
        // unless a trace token asks for the request to be recorded
        sampler: new tracing.ParentBasedSampler({
          root: new ForceableRootSampler(new tracing.TraceIdRatioBasedSampler(params.traceExporter.sampling))
        }),
        metricReaders: this.getMetricReaders(params),
        logRecordProcessors: this.getLogRecordProcessors(params),
        instrumentations: this.instrumentations
      });

      this.sdk.start();
      this.requestTracer = new OtelRequestTracer(this);
      registerRequestTracer(this.requestTracer);
      this.updatePatch(params);
    } catch (err) {
      this.stopSdk().catch(() => {});
      throw err;
    }
  }

  /**
   * Stop the SDK and what {@link startSdk} created with it
   * @returns once what was recorded is exported
   */
  protected async stopSdk(): Promise<void> {
    const { sdk, loggerProvider } = this;
    if (this.requestTracer && useRequestTracer() === this.requestTracer) {
      registerRequestTracer(undefined);
    }
    this.requestTracer?.close();
    this.requestTracer = undefined;
    this.unpatch();
    // The SDK shutdown leaves the instrumentations enabled
    this.instrumentations?.forEach(instrumentation => instrumentation.disable());
    this.otelLogger?.close();
    this.sdk = this.loggerProvider = this.loggerExporter = this.otelLogger = undefined;
    if (sdk) {
      // The SDK shutdown leaves its providers registered: another SDK could not register its own
      trace.disable();
      metrics.disable();
      propagation.disable();
      context.disable();
      logs.disable();
    }
    await Promise.all([loggerProvider?.shutdown(), sdk?.shutdown()]);
  }

  /**
   * Span processors of the SDK: `session.id` attribute then export
   * @param params - the service parameters
   * @returns the processors, empty when the trace exporter is disabled
   */
  protected getSpanProcessors(params: OtelServiceParameters = this.parameters): tracing.SpanProcessor[] {
    const exporter = this.getTraceExporter(params);
    return exporter ? [new SessionIdSpanProcessor(), new tracing.BatchSpanProcessor({ exporter })] : [];
  }

  /**
   * Metric readers of the SDK
   *
   * An empty list, not undefined, when disabled: the SDK would otherwise read its exporters from the environment
   * @param params - the service parameters
   * @returns the readers, empty when the metric exporter is disabled
   */
  protected getMetricReaders(params: OtelServiceParameters = this.parameters): MetricReader[] {
    if (params.metricExporter?.enable === false) {
      return [];
    }
    return [
      new PeriodicExportingMetricReader({
        exporter: params.metricExporter?.type === "console" ? new ConsoleMetricExporter() : new OTLPMetricExporter()
      })
    ];
  }

  /**
   * Log record processors of the SDK global logger provider
   *
   * The Webda logs use their own provider ({@link loggerProvider}). When the logger exporter is disabled, the SDK
   * gets an empty list so it does not read its exporters from the environment.
   * @param params - the service parameters
   * @returns an empty list when the logger exporter is disabled, else undefined (SDK defaults)
   */
  protected getLogRecordProcessors(params: OtelServiceParameters = this.parameters): LogRecordProcessor[] | undefined {
    return params.loggerExporter?.enable === false ? [] : undefined;
  }

  /**
   * Check whether the caller can enable web tracing
   *
   * Anonymous callers are refused. Override to change the policy.
   * @param context - the caller context
   * @returns true if allowed
   */
  protected async canEnableWebTracing(context: Context): Promise<boolean> {
    const allowed = this.parameters.webTracing?.allowedEmails ?? [];
    if (!allowed.length || !context.getCurrentUserId()) {
      return false;
    }
    if (allowed.includes("*")) {
      return true;
    }
    const email = (await context.getCurrentUser())?.getEmail?.();
    if (!email || email.length > 320) {
      return false;
    }
    return allowed.some(pattern => {
      try {
        return new RegExp(`^(?:${pattern})$`, "i").test(email);
      } catch {
        this.log("WARN", `Invalid web tracing allowedEmails pattern ${pattern}`);
        return false;
      }
    });
  }

  /**
   * Enable web tracing for the current user
   *
   * @param sessionId - the tracing session to join, generated when omitted: 1 to 128 characters among
   * `A-Z a-z 0-9 . _ : -`
   * @returns the trace token to send as `X-Webda-Trace` and its expiration
   * @throws WebdaError.Forbidden when the caller is not allowed
   * @throws WebdaError.BadRequest when the session id is not valid
   */
  @Operation({
    id: "Otel.EnableWebTracing",
    rest: { method: "post", path: "otel/tracing" },
    graphql: false,
    grpc: false,
    mcp: false
  })
  async enableWebTracing(sessionId?: string): Promise<{ token: string; sessionId: string; expiresAt: number }> {
    const ctx = useContext();
    if (!(await this.canEnableWebTracing(ctx))) {
      throw new WebdaError.Forbidden("Web tracing is not allowed");
    }
    // The operation input schema cannot carry constraints on a method argument: checked here
    if (sessionId !== undefined && sessionId !== "" && !SESSION_ID_PATTERN.test(sessionId)) {
      throw new WebdaError.BadRequest("Invalid sessionId");
    }
    sessionId = sessionId || randomUUID();
    const duration = this.parameters.webTracing?.duration ?? 900;
    // The uid claim is for logs only, never the session userId
    const token = await useCrypto().jwtSign(
      { sid: sessionId, uid: ctx.getCurrentUserId() },
      { audience: TRACE_TOKEN_AUDIENCE, expiresIn: duration }
    );
    return { token, sessionId, expiresAt: Date.now() + duration * 1000 };
  }

  /**
   * Verify a trace token
   * @param token - the `X-Webda-Trace` value
   * @returns the claims or undefined when the token is invalid, expired or not a trace token
   */
  async verifyTraceToken(token: string): Promise<{ sid: string; uid: string } | undefined> {
    try {
      const claims = await useCrypto().jwtVerify(token, { audience: TRACE_TOKEN_AUDIENCE });
      // A token without a session cannot trace anything
      if (typeof claims?.sid !== "string" || claims.sid === "") {
        return undefined;
      }
      return { sid: claims.sid, uid: claims.uid };
    } catch {
      return undefined;
    }
  }

  /**
   * Create the trace exporter based on parameters
   * @param params - the service parameters
   * @returns the trace exporter or undefined if disabled
   */
  getTraceExporter(params: OtelServiceParameters = this.parameters): tracing.SpanExporter | undefined {
    if (params.traceExporter?.enable === false) {
      return undefined;
    }
    return params.traceExporter?.type === "console" ? new tracing.ConsoleSpanExporter() : new OTLPTraceExporter();
  }

  /**
   * Patch or unpatch the services depending on the trace exporter configuration
   * @param params - the service parameters
   * @returns this
   */
  updatePatch(params: OtelServiceParameters = this.parameters): this {
    if (params.traceExporter?.enable !== false) {
      this.patch();
    } else {
      this.unpatch();
    }
    return this;
  }

  /**
   * Remove patched methods
   */
  unpatch() {
    if (!this.stubs) return;
    for (const [object, methods] of this.stubs) {
      for (const [method, original] of Object.entries(methods)) {
        Reflect.set(object, method, original);
      }
    }
    this.stubs = undefined;
  }

  /**
   * Wrap a method
   * @param object - the object owning the method
   * @param method - the method name
   * @param wrapper - return the replacement from the bound original
   */
  protected _wrap(object: object, method: string, wrapper: Function) {
    const original: unknown = Reflect.get(object, method);
    if (typeof original !== "function") return;
    this.stubs ??= new Map();
    const objectStubs = this.stubs.get(object) ?? {};
    this.stubs.set(object, objectStubs);
    // Already patched
    if (objectStubs[method]) return;
    try {
      if (!Reflect.set(object, method, wrapper(original.bind(object)))) {
        diag.debug(`Cannot wrap read-only method ${method}`);
        return;
      }
      objectStubs[method] = original;
    } catch {
      // Read-only methods (e.g. lifecycle methods guarded by state decorators) cannot be wrapped
      diag.debug(`Cannot wrap read-only method ${method}`);
    }
  }

  /**
   * Patch all services to add span
   */
  patch() {
    const tracer = trace.getTracer("webda");
    const router = useRouter();
    // Expose the tracer to the request: its server span is started by the OtelRequestTracer
    this._wrap(router, "execute", (original: Function) => {
      return async (ctx: WebContext) => {
        ctx.setExtension("otel", tracer);
        return original(ctx);
      };
    });
    diag.debug(`Applying patch for each services`);
    const services = useCore().getServices();
    for (const i in services) {
      // Avoid patching itself, the router already wrapped above, and a service that could not be created
      if (!services[i] || services[i] === this || services[i] === router) continue;
      for (const p of Object.getOwnPropertyNames(services[i].constructor.prototype).filter(
        item => item !== "constructor" && typeof Reflect.get(services[i], item) === "function"
      )) {
        this._wrap(services[i], p, (original: Function) => {
          return (...args: any[]) => {
            const spanName = `${i}.${p}`;
            // Avoid recursive function to be created child span
            const activeSpan = trace.getActiveSpan() as { name?: string } & ReturnType<typeof trace.getActiveSpan>;
            if (activeSpan?.name === spanName) {
              return original(...args);
            }
            return tracer.startActiveSpan(spanName, span => {
              let res;
              try {
                res = original(...args);
              } catch (err) {
                span.addEvent("error", { message: err instanceof Error ? err.message : String(err) });
                span.end();
                throw err;
              }
              if (res instanceof Promise) {
                return res.finally(() => {
                  span.end();
                });
              } else {
                span.end();
                return res;
              }
            });
          };
        });
      }
    }
  }
}

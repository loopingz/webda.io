import {
  CorsOriginFilter,
  HttpContext,
  registerRequestTracer,
  Route,
  Service,
  Session,
  useCore,
  useRouter,
  useService,
  WebContext,
  WebdaError,
  type RequestTracer,
  type TracedRequest
} from "@webda/core";
import { AsyncJobService, AsyncJobServiceParameters } from "@webda/async";
import { WebdaApplicationTest } from "@webda/core/lib/test/index.js";
import { QueryCostError } from "@webda/ql";
import { suite, test } from "@webda/test";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import { vi } from "vitest";
import { AWSEventsHandler } from "../../test/fixture.js";
import { LambdaServer, LambdaServerParameters, LAUNCH_ANY_SERVICE } from "./lambdaserver.service.js";

/**
 * Service exposing routes used by the tests
 */
class ExceptionExecutor extends Service {
  /**
   * @param ctx - the context
   */
  @Route("/route/broken/{type}")
  async _brokenRoute(ctx: WebContext) {
    const type = ctx.getParameters().type;
    if (type === "unauthorized") {
      throw new WebdaError.Unauthorized("OnPurpose");
    } else if (type === "401") {
      throw 401;
    } else if (type === "Error") {
      throw new Error();
    } else if (type === "query") {
      throw new QueryCostError(50);
    } else if (type === "unavailable") {
      throw new WebdaError.ServiceUnavailable("OnPurpose");
    }
  }

  /**
   * @param ctx - the context
   */
  @Route("/route/string{?test?}")
  async onString(ctx: WebContext) {
    ctx.write(`CodeCoverage${ctx.getParameters().test || ""}`);
  }

  /**
   * @param ctx - the context
   */
  @Route("/route/change", ["POST"])
  async onChange(ctx: WebContext) {
    ctx.write("changed");
  }

  /**
   * @param ctx - the context
   */
  @Route("/route/absolute")
  async onAbsolute(ctx: WebContext) {
    ctx.write(
      JSON.stringify({
        relative: ctx.getHttpContext().getRelativeUri(),
        absolute: ctx.getHttpContext().getAbsoluteUrl("/target")
      })
    );
  }

  /**
   * @param ctx - the context
   */
  @Route("/route/origin")
  async onOrigin(ctx: WebContext) {
    const http = ctx.getHttpContext();
    ctx.write(
      JSON.stringify({
        origin: http.getOrigin(),
        clientIp: http.getClientIp(),
        forwarded: Object.keys(http.getHeaders()).filter(name => name.startsWith("x-forwarded-"))
      })
    );
  }

  /**
   * @param ctx - the context
   */
  @Route("/route/body", ["POST"])
  async onBody(ctx: WebContext) {
    const body = await ctx.getHttpContext().getRawBody();
    ctx.write(JSON.stringify(body === undefined ? { none: true } : { text: body.toString(), size: body.length }));
  }

  /**
   * @param ctx - the context
   */
  @Route("/route/cookies{?a*}")
  async onCookies(ctx: WebContext) {
    ctx.cookie("context", "1");
    // A session that did not change has no cookie to send
    ctx.getSession<any>().visited = true;
    ctx.setHeader("Set-Cookie", "raw=1");
    ctx.write(`${ctx.getHttpContext().getUrl()} ${ctx.getHttpContext().getUniqueHeader("x-list")}`);
  }

  /**
   * @param ctx - the context
   */
  @Route("/route/binary/{mode}")
  async onBinary(ctx: WebContext) {
    const bytes = Buffer.from([0x89, 0x50, 0xff, 0x00, 0xc3]);
    ctx.setHeader("Content-Type", "image/png");
    if (ctx.getParameters().mode === "stream") (await ctx.getOutputStream()).write(bytes);
    else ctx.write(bytes);
  }

  /**
   * @param ctx - the context
   */
  @Route("/route/param/{uuid}{?test?}")
  async onParamString(ctx: WebContext) {
    ctx.write(`CodeCoverage${ctx.getParameters().uuid}${ctx.getParameters().test || ""}`);
  }
}

@suite
class LambdaHandlerTest extends WebdaApplicationTest {
  evt: any;
  handler: LambdaServer;
  context: any = {};
  badCheck: boolean = false;
  newExcept: boolean = false;
  filters: any[] = [];

  getTestConfiguration() {
    return {
      version: 3,
      parameters: {},
      services: {
        ExceptionExecutor: { type: "Test/ExceptionExecutor" },
        DebugMailer: { type: "WebdaTest/Mailer" },
        awsEvents: { type: "Test/AWSEvents" }
      }
    } as any;
  }

  async tweakApp(app: any) {
    await super.tweakApp(app);
    app.addModda("Test/ExceptionExecutor", ExceptionExecutor);
    app.addModda("Test/AWSEvents", AWSEventsHandler);
  }

  async beforeEach() {
    await super.beforeEach();
    this.handler = this.registerService(
      new LambdaServer("LambdaServer", new LambdaServerParameters().load({}))
    ).resolve();
    await this.handler.init();
    // Accept test.webda.io origins
    const router: any = useRouter();
    router._requestFilters = [];
    router._requestCORSFilters = [
      {
        checkRequest: async ctx =>
          (ctx.getHttpContext().getUniqueHeader("origin") || "").match(/^https:\/\/test\.webda\.io$/) !== null
      }
    ];
    this.evt = {
      httpMethod: "GET",
      headers: {
        Cookie: "webda=plop;",
        "X-Forwarded-Port": "443",
        "X-Forwarded-Proto": "https"
      },
      requestContext: {
        identity: {}
      },
      path: "/prefix/route/string",
      resource: "/route/string",
      body: JSON.stringify({})
    };
    this.getMailer().sent = [];
    delete useCore().getServices()["Jobs"];
    AWSEventsHandler.lastEvents = [];
  }

  getMailer(): any {
    return this.webda.getService("DebugMailer");
  }

  @test
  async checkRequestNoRequestFilter() {
    this.ensureGoodCSRF();
    this.evt.queryStringParameters = { test: "Plop" };
    const res = await this.handler.handleRequest(this.evt, this.context);
    // No filter return ok now
    assert.strictEqual(res.statusCode, 200);
  }

  @test
  async checkRequestRefusedRequest() {
    this.ensureGoodCSRF();
    this.evt.queryStringParameters = { test: "Plop" };
    useRouter().registerRequestFilter({
      checkRequest: async () => false
    });
    const res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.statusCode, 403);
  }

  @test
  async checkRequestRedirect() {
    this.ensureGoodCSRF();
    this.evt.queryStringParameters = { test: "Plop" };
    useRouter().registerRequestFilter({
      checkRequest: async () => {
        throw new WebdaError.Redirect("Need Auth", "https://google.com");
      }
    });
    const res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.statusCode, 302);
    assert.strictEqual(res.headers.Location, "https://google.com");
  }

  @test
  async handleRequestCustomLaunch() {
    this.handler.getParameters().allowedLaunchServices = ["DebugMailer"];
    await this.handler.handleRequest(
      {
        command: "launch",
        service: "DebugMailer",
        method: "send",
        args: ["test"]
      },
      undefined
    );
    assert.strictEqual(this.getMailer().sent[0], "test");
  }

  @test
  async handleRequestCustomLaunchBadService() {
    this.handler.getParameters().allowedLaunchServices = ["DebugMailers"];
    await assert.rejects(
      () =>
        this.handler.handleRequest(
          {
            command: "launch",
            service: "DebugMailers",
            method: "send",
            args: ["test"]
          },
          undefined
        ),
      WebdaError.NotFound
    );
    assert.strictEqual(this.getMailer().sent.length, 0);
  }

  @test
  async handleRequestCustomLaunchBadMethod() {
    this.handler.getParameters().allowedLaunchServices = ["DebugMailer"];
    await assert.rejects(
      () =>
        this.handler.handleRequest(
          {
            command: "launch",
            service: "DebugMailer",
            method: "sends"
          },
          undefined
        ),
      WebdaError.NotFound
    );
    assert.strictEqual(this.getMailer().sent.length, 0);
  }

  @test
  async handleRequestKnownRoute() {
    this.ensureGoodCSRF();
    const res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.body, "CodeCoverage");
    assert.strictEqual(res.headers["Access-Control-Allow-Origin"], "https://test.webda.io");
    // The one of every server: the function does not know that the other hosts of the domain serve HTTPS
    assert.strictEqual(res.headers["Strict-Transport-Security"], "max-age=15552000");
  }

  @test
  async preflightEchoesRequestedHeadersAndRouterOnes() {
    this.ensureGoodCSRF();
    useRouter().addCorsAllowedHeaders("traceparent", "X-Webda-Trace");
    this.evt.httpMethod = "OPTIONS";
    this.evt.headers["Access-Control-Request-Headers"] = "X-Api-Key, traceparent";
    const res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.statusCode, 204);
    const allowed = String(res.headers["Access-Control-Allow-Headers"])
      .split(",")
      .map(h => h.trim().toLowerCase());
    for (const h of ["x-api-key", "traceparent", "x-webda-trace", "content-type"]) assert.ok(allowed.includes(h), h);
    assert.strictEqual(allowed.filter(h => h === "traceparent").length, 1);
    assert.strictEqual(res.headers["Access-Control-Allow-Origin"], "https://test.webda.io");
  }

  @test
  async preflightDisallowedOriginHasNoCors() {
    this.evt.headers.Origin = "https://evil.webda.io";
    this.evt.httpMethod = "OPTIONS";
    this.evt.headers["Access-Control-Request-Headers"] = "X-Api-Key";
    const res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.statusCode, 404);
    assert.deepStrictEqual(
      Object.keys(res.headers).filter(h => h.toLowerCase().startsWith("access-control")),
      []
    );
    assert.strictEqual(res.headers["Vary"], "Origin");
  }

  @test
  async handleRequestIdHeader() {
    this.ensureGoodCSRF();
    this.handler.getParameters().lambdaRequestHeader = "x-webda-request-id";
    const res = await this.handler.handleRequest(this.evt, {
      ...this.context,
      awsRequestId: "toto"
    });
    assert.strictEqual(res.body, "CodeCoverage");
    assert.strictEqual(res.headers["x-webda-request-id"], "toto");
  }

  @test
  async handleRequestKnownRouteWithParamAndQuery() {
    this.ensureGoodCSRF();
    this.evt.queryStringParameters = { test: "Plop" };
    this.evt.path = "/prefix/route/param/myid";
    this.evt.resource = "/route/param/{uuid}";
    this.evt.pathParameters = { uuid: "myid" };
    const res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.body, "CodeCoveragemyidPlop");
  }

  @test
  async handleRequestStagedKeepsPrefix() {
    this.ensureGoodCSRF();
    this.evt.headers.Host = "api.webda.io";
    this.evt.path = "/prod/route/absolute";
    this.evt.resource = "/route/absolute";
    const res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(JSON.parse(res.body), {
      relative: "/route/absolute",
      absolute: "https://api.webda.io/prod/target"
    });
  }

  @test
  async handleRequestKnownRouteWithParam() {
    this.ensureGoodCSRF();
    this.evt.path = "/prefix/route/param/myid";
    this.evt.resource = "/route/param/{uuid}";
    this.evt.pathParameters = { uuid: "myid" };
    const res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.body, "CodeCoveragemyid");
  }

  @test
  async handleRequestKnownRouteWithQuery() {
    this.ensureGoodCSRF();
    this.evt.queryStringParameters = { test: "Plop" };
    const res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.body, "CodeCoveragePlop");
  }

  @test
  async responseCookiesWithAndWithoutOptions() {
    const context = await this.newContext();
    context.cookie("plain", "hello world");
    context.cookie("secured", "value", { httpOnly: true, secure: true, path: "/api" });
    const result = await this.handler.handleLambdaReturn(context);
    assert.ok(result.multiValueHeaders["Set-Cookie"].includes("plain=hello%20world"));
    assert.ok(result.multiValueHeaders["Set-Cookie"].includes("secured=value; Path=/api; HttpOnly; Secure"));
    // The session cookie carries its expiry
    const logged = await this.newContext<WebContext>();
    const session = new Session();
    session.login("u1", "a@b.c:email");
    await useService("SessionManager").save(logged, session);
    const [cookie] = (await this.handler.handleLambdaReturn(logged)).multiValueHeaders["Set-Cookie"];
    assert.ok(cookie.includes("Max-Age=604800"), cookie);
  }

  @test
  async handleRequestWithoutContextNorMethod() {
    this.ensureGoodCSRF();
    // GET by default, the Lambda context is optional
    delete this.evt.httpMethod;
    const res = await this.handler.handleRequest(this.evt);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body, "CodeCoverage");
  }

  @test
  async eventsOfAnotherFormatAreRefused() {
    const log = vi.spyOn(this.handler, "log");
    const refused = async (event: any) => {
      log.mockClear();
      const res = await this.handler.handleRequest(event, this.context);
      assert.ok(log.mock.calls.some(([level, message]) => level === "ERROR" && /payload format 1\.0/.test(message)));
      return res;
    };
    // Payload format 2.0 of an HTTP API or a function URL, then a WebSocket API
    assert.deepStrictEqual(
      await refused({
        version: "2.0",
        routeKey: "$default",
        rawPath: "/route/string",
        rawQueryString: "",
        headers: { host: "api.example.com" },
        requestContext: { http: { method: "POST", path: "/route/string", sourceIp: "203.0.113.9" } }
      }),
      { statusCode: 501, headers: {} }
    );
    assert.strictEqual((await refused({ requestContext: { connectionId: "a" }, body: "{}" })).statusCode, 501);
    await assert.rejects(() => this.handler.handleRequest({ unknown: true }, this.context), /not a request/);
    vi.restoreAllMocks();
  }

  @test
  async binaryResponsesAreEncoded() {
    this.ensureGoodCSRF();
    for (const mode of ["write", "stream"]) {
      this.evt.path = `/route/binary/${mode}`;
      this.evt.resource = undefined;
      const res = await this.handler.handleRequest(this.evt, this.context);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.isBase64Encoded, true, mode);
      assert.deepStrictEqual([...Buffer.from(res.body, "base64")], [0x89, 0x50, 0xff, 0x00, 0xc3]);
      assert.strictEqual(res.headers["Content-Type"], "image/png");
    }
  }

  @test
  async repeatedValuesAreKept() {
    const event = {
      httpMethod: "GET",
      path: "/route/cookies",
      requestContext: { identity: {} },
      headers: { host: "api.example.com", "X-List": "2" },
      multiValueHeaders: { host: ["api.example.com"], "X-List": ["1", "2"] },
      queryStringParameters: { a: "2" },
      multiValueQueryStringParameters: { a: ["1", "2"] }
    };
    let res = await this.handler.handleRequest(event, this.context);
    assert.strictEqual(res.body, "/route/cookies?a=1&a=2 1, 2");
    // The cookies of the context and the ones of a header, in the only form a load balancer reads
    res = await this.handler.handleRequest(
      { ...event, requestContext: { elb: {} }, headers: undefined, queryStringParameters: undefined },
      this.context
    );
    const cookies: string[] = res.multiValueHeaders["Set-Cookie"];
    assert.deepStrictEqual(
      cookies.map(cookie => cookie.split("=")[0]),
      ["context", "webda", "raw"]
    );
  }

  @test
  async loadBalancerEvents() {
    const event = { httpMethod: "GET", path: "/route/param/a", requestContext: { elb: {} } };
    // The load balancer gives the query as it was sent, still encoded
    let res = await this.handler.handleRequest(
      { ...event, headers: { host: "api.example.com" }, queryStringParameters: { test: "a%20%26b" } },
      this.context
    );
    assert.strictEqual(res.body, "CodeCoverageaa &b");
    assert.ok(res.headers["Strict-Transport-Security"]);
    // With lists of values in the request, it only reads the lists of the response
    res = await this.handler.handleRequest(
      {
        ...event,
        multiValueHeaders: { host: ["api.example.com"] },
        multiValueQueryStringParameters: { test: ["a%20%26b"] }
      },
      this.context
    );
    assert.strictEqual(res.body, "CodeCoverageaa &b");
    assert.strictEqual(res.multiValueHeaders["Strict-Transport-Security"]?.length, 1);
  }

  @test
  async lambdaReturnWithoutHeaders() {
    const context = await this.newContext();
    vi.spyOn(context, "getResponseHeaders").mockReturnValue(undefined);
    const result = await this.handler.handleLambdaReturn(context);
    assert.deepStrictEqual(result.headers, {});
    vi.restoreAllMocks();
  }

  @test
  async handleRequestUnknownRoute() {
    this.ensureGoodCSRF();
    this.evt.path = "/route/unknown";
    this.evt.resource = "/route/unknown";
    delete this.evt.headers.Cookie;
    const res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.statusCode, 404);
  }

  @test
  async handleRequestThrow401() {
    this.ensureGoodCSRF();
    this.evt.path = "/route/broken/401";
    this.evt.resource = "/route/broken/401";
    let res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.statusCode, 401);
    this.evt.path = "/route/broken/unauthorized";
    this.evt.resource = "/route/broken/unauthorized";
    res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.statusCode, 401);
  }

  @test
  async handleRequestErrorStatus() {
    this.ensureGoodCSRF();
    // The errors of the queries are no HttpError: their status is the one of the answer too
    for (const [type, status] of [
      ["query", 400],
      ["unavailable", 503]
    ] as [string, number][]) {
      this.evt.path = `/route/broken/${type}`;
      this.evt.resource = `/route/broken/${type}`;
      assert.strictEqual((await this.handler.handleRequest(this.evt, this.context)).statusCode, status, type);
    }
  }

  @test
  async handleRequestThrowError() {
    this.ensureGoodCSRF();
    this.evt.path = "/route/broken/Error";
    this.evt.resource = "/route/broken/Error";
    const res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.statusCode, 500);
  }

  @test
  async handleRequestOPTIONS() {
    this.ensureGoodCSRF();
    this.evt.httpMethod = "OPTIONS";
    const res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers["Access-Control-Allow-Methods"], "GET");
    assert.strictEqual(res.headers["Access-Control-Max-Age"], 3600);
  }

  @test
  async handleRequestOPTIONSWith404() {
    this.ensureGoodCSRF();
    this.evt.path = "/route/unknown";
    this.evt.resource = "/route/unknown";
    this.evt.httpMethod = "OPTIONS";
    const res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.statusCode, 404);
  }

  @test
  async cov() {
    this.ensureGoodCSRF();
    this.evt.httpMethod = "POST";
    this.evt.headers["X-Forwarded-Port"] = "wew";
    this.evt.headers["Content-Type"] = "text/plain";
    this.evt.body = "{wew''";
    // Should fallback on port 443
    const res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.statusCode, 404);
  }

  @test
  async handleRequestOriginCSRF() {
    this.evt.headers.Origin = "https://test3.webda.io";
    this.evt.headers.Host = "test4.webda.io";
    // Read without CORS header, as on the other servers: the page of the other site does not see the answer
    const read = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(read.statusCode, 200);
    assert.strictEqual(read.headers["Access-Control-Allow-Origin"], undefined);
    assert.strictEqual(read.headers["Vary"], "Origin");
    // Nothing changes, no cookie included
    this.evt.httpMethod = "POST";
    this.evt.path = this.evt.resource = "/route/change";
    const refused = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(refused.statusCode, 403);
    assert.deepStrictEqual(refused.multiValueHeaders["Set-Cookie"], []);
  }

  @test
  async acceptedOrigins() {
    const router: any = useRouter();
    const { csrfOrigins } = router;
    router.csrfOrigins = new CorsOriginFilter(["https://forms.example.com"]);
    try {
      this.evt.httpMethod = "POST";
      this.evt.path = this.evt.resource = "/route/change";
      this.evt.headers.Host = "api.example.com";
      // Its own pages, a form of csrfOrigins, a front-end the CORS filters accept
      for (const [origin, cors] of [
        ["https://api.example.com", undefined],
        ["https://forms.example.com", undefined],
        ["https://test.webda.io", "https://test.webda.io"]
      ]) {
        this.evt.headers.Origin = origin;
        const res = await this.handler.handleRequest(this.evt, this.context);
        assert.strictEqual(res.statusCode, 200, origin);
        assert.strictEqual(res.body, "changed");
        assert.strictEqual(res.headers["Access-Control-Allow-Origin"], cors);
      }
      for (const origin of ["http://api.example.com", "https://api.example.com:8443", "null"]) {
        this.evt.headers.Origin = origin;
        assert.strictEqual((await this.handler.handleRequest(this.evt, this.context)).statusCode, 403, origin);
      }
    } finally {
      router.csrfOrigins = csrfOrigins;
    }
  }

  @test
  async handleRequestRefererNoCORS() {
    // No more fallback on referer for CORS
    // But request should be served as no CORS is requested (lack of Origin)
    this.evt.headers.Referer = "https://test.webda.io";
    this.evt.headers.Host = "test.webda.io";
    const res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.headers["Access-Control-Allow-Origin"], undefined);
    assert.strictEqual(res.statusCode, 200);
  }

  @test
  async handleRequestHardStopCheckRequest() {
    this.evt.headers.Host = "test.webda.io";
    useRouter().registerRequestFilter(this);
    let res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.statusCode, 410);
    this.badCheck = true;
    res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.statusCode, 500);
    this.newExcept = true;
    res = await this.handler.handleRequest(this.evt, this.context);
    assert.strictEqual(res.statusCode, 429);
  }

  async checkRequest(): Promise<boolean> {
    if (this.newExcept) {
      throw new WebdaError.TooManyRequests("Too many requests");
    }
    if (this.badCheck) {
      throw new Error("Unknown");
    }
    throw 410;
  }

  ensureGoodCSRF() {
    this.evt.headers.Origin = "https://test.webda.io";
    this.evt.headers.Host = "test.webda.io";
  }

  @test
  async awsEvents() {
    const service: AWSEventsHandler = this.webda.getService("awsEvents");
    const folder = path.join(process.cwd(), "test", "aws-events");
    for (const file of fs.readdirSync(folder)) {
      AWSEventsHandler.lastEvents = [];
      const event = JSON.parse(fs.readFileSync(path.join(folder, file)).toString());
      await this.handler.handleRequest(event, this.context);
      if (file === "api-gateway-aws-proxy.json") {
        assert.strictEqual(service.getEvents().length, 0, "API Gateway should go through the normal request handling");
      } else {
        assert.notStrictEqual(service.getEvents().length, 0, "Should have get some events:" + file);
      }
    }
    // Manual registration
    const manual = {
      isAWSEventHandled: () => true,
      handleAWSEvent: async () => {
        manualCount++;
      }
    };
    let manualCount = 0;
    this.handler.registerAWSEventsHandler(manual);
    this.handler.registerAWSEventsHandler(manual);
    await this.handler.handleRequest({ awslogs: {} }, this.context);
    assert.strictEqual(manualCount, 1);
    // A handler only gets the events it handles
    let declined = 0;
    this.handler.registerAWSEventsHandler({
      isAWSEventHandled: () => false,
      handleAWSEvent: async () => {
        declined++;
      }
    });
    await this.handler.handleRequest({ awslogs: {} }, this.context);
    assert.strictEqual(manualCount, 2);
    assert.strictEqual(declined, 0);
  }

  /**
   * Wildcard path from API Gateway were missing the prefix
   *
   * @see https://github.com/loopingz/webda.io/issues/193
   */
  @test
  async computePrefix() {
    const httpContext = new HttpContext("test.webda.io", "GET", "/prefix/static1234/test/subfolder/index.html");
    this.handler.computePrefix(
      {
        path: "/prefix/static1234/test/subfolder/index.html",
        resource: "/static1234/{path+}",
        pathParameters: {
          path: "test/subfolder/index.html"
        }
      },
      httpContext
    );
    assert.strictEqual(httpContext.getRelativeUri(), "/static1234/test/subfolder/index.html");
    assert.strictEqual(httpContext.prefix, "/prefix");
  }

  /**
   * Register a recording tracer
   * @returns the recorded traces
   */
  recordTraces(): { request: TracedRequest; statuses: number[] }[] {
    const traced: { request: TracedRequest; statuses: number[] }[] = [];
    registerRequestTracer({
      trace: async (request, fn) => {
        const entry = { request, statuses: [] as number[] };
        traced.push(entry);
        return fn({ setStatus: code => entry.statuses.push(code) });
      }
    } as RequestTracer);
    return traced;
  }

  @test
  async traceRequestSourceIp() {
    const traced = this.recordTraces();
    try {
      this.evt.requestContext.identity.sourceIp = "198.51.100.7";
      this.evt.headers["X-Forwarded-For"] = "10.0.0.1, 203.0.113.9";
      this.evt.queryStringParameters = { test: "Plop" };
      const res = await this.handler.handleRequest(this.evt, this.context);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(traced.length, 1);
      assert.strictEqual(traced[0].request.protocol, "http");
      assert.strictEqual(traced[0].request.method, "GET");
      assert.strictEqual(traced[0].request.path, "/prefix/route/string");
      assert.strictEqual(traced[0].request.clientIp, "198.51.100.7");
      assert.strictEqual(traced[0].request.headers["x-forwarded-for"], "10.0.0.1, 203.0.113.9");
      assert.strictEqual(traced[0].request.headers["x-forwarded-port"], "443");
      assert.strictEqual(traced[0].request.headers["X-Forwarded-For"], undefined);
      assert.deepStrictEqual(traced[0].statuses, [200]);
    } finally {
      registerRequestTracer(undefined);
    }
  }

  @test
  async traceRequestForwardedFor() {
    const traced = this.recordTraces();
    try {
      this.evt.requestContext = { elb: { targetGroupArn: "arn" } };
      this.evt.headers["X-Forwarded-For"] = "10.0.0.1, 203.0.113.9";
      await this.handler.handleRequest(this.evt, this.context);
      assert.strictEqual(traced[0].request.clientIp, "203.0.113.9");
      // Garbage never throws
      this.evt.headers["X-Forwarded-For"] = "not an ip";
      const res = await this.handler.handleRequest(this.evt, this.context);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(traced[1].request.clientIp, undefined);
    } finally {
      registerRequestTracer(undefined);
    }
  }

  @test
  async traceRequestRefusedOrigin() {
    const traced = this.recordTraces();
    try {
      this.evt.headers.Origin = "https://evil.example";
      this.evt.httpMethod = "POST";
      this.evt.path = this.evt.resource = "/route/change";
      const res = await this.handler.handleRequest(this.evt, this.context);
      assert.strictEqual(res.statusCode, 403);
      assert.deepStrictEqual(traced[0].statuses, [403]);
    } finally {
      registerRequestTracer(undefined);
    }
  }

  @test
  async traceRequestSkipsNonHttpEvents() {
    this.handler.getParameters().allowedLaunchServices = ["DebugMailer"];
    const traced = this.recordTraces();
    try {
      await this.handler.handleRequest({ command: "launch", service: "DebugMailer", method: "send" }, this.context);
      await this.handler.handleRequest({ awslogs: {} }, this.context);
      assert.strictEqual(traced.length, 0);
    } finally {
      registerRequestTracer(undefined);
    }
  }

  /**
   * Run fn capturing the WARN log messages
   * @param fn - the function to run
   * @returns the first argument of each WARN log
   */
  async warnings(fn: () => Promise<void>): Promise<string[]> {
    const memoryLogger = new MemoryLogger(useWorkerOutput());
    try {
      await fn();
    } finally {
      memoryLogger.close();
    }
    return memoryLogger
      .getLogs()
      .filter(m => m.log?.level === "WARN")
      .map(m => m.log!.args[0]);
  }

  @test
  async traceRequestDefaults() {
    const traced = this.recordTraces();
    try {
      // Plain http listener of a load balancer, HTTP/1.1, no path
      this.evt.headers["X-Forwarded-Proto"] = "http";
      this.evt.requestContext = { elb: { targetGroupArn: "arn" }, protocol: "HTTP/1.1" };
      this.evt.path = undefined;
      this.evt.resource = undefined;
      const res = await this.handler.handleRequest(this.evt, this.context);
      assert.strictEqual(traced[0].request.path, "/");
      assert.strictEqual(traced[0].request.scheme, "http");
      assert.strictEqual(traced[0].request.protocolVersion, "1.1");
      // No HSTS over plain http
      assert.strictEqual(res.headers["Strict-Transport-Security"], undefined);
      // A protocol without version is unknown
      this.evt.requestContext.protocol = "HTTP/";
      await this.handler.handleRequest(this.evt, this.context);
      assert.strictEqual(traced[1].request.protocolVersion, undefined);
    } finally {
      registerRequestTracer(undefined);
    }
  }

  @test
  async traceRequestStatusFailure() {
    registerRequestTracer({
      trace: async (_request, fn) =>
        fn({
          setStatus: () => {
            throw new Error("tracer broken");
          }
        })
    });
    try {
      let res: any;
      const warnings = await this.warnings(async () => {
        res = await this.handler.handleRequest(this.evt, this.context);
      });
      // The response is not affected
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body, "CodeCoverage");
      assert.ok(warnings.includes("Request tracer failed to record the status"), warnings.join(", "));
    } finally {
      registerRequestTracer(undefined);
    }
  }

  /**
   * Ask /route/origin what the application sees of a request
   * @param requestContext - the fields of the platform
   * @param headers - the headers of the request
   * @param event - other fields of the event
   * @returns the origin, client address and forwarded headers
   */
  async originOf(requestContext: any, headers: any, event: any = {}): Promise<any> {
    const res = await this.handler.handleRequest(
      { httpMethod: "GET", path: "/route/origin", requestContext, headers, ...event },
      this.context
    );
    assert.strictEqual(res.statusCode, 200);
    const result = JSON.parse(res.body);
    // Over HTTPS, and not for localhost: a browser would refuse plain HTTP on every port of the machine
    assert.strictEqual(
      res.headers["Strict-Transport-Security"] !== undefined,
      result.origin.startsWith("https:") && result.origin !== "https://localhost"
    );
    return result;
  }

  @test
  async originFromTheApiGateway() {
    const gateway = { domainName: "api.example.com", identity: { sourceIp: "198.51.100.7" } };
    const expected = { origin: "https://api.example.com", clientIp: "198.51.100.7", forwarded: [] };
    // Nothing the client sends changes what the gateway says, and what it sent does not reach the application
    for (const headers of [
      { Host: "api.example.com" },
      { "CloudFront-Forwarded-Proto": "http" },
      { "cloudfront-forwarded-proto": "https://other.example.com/?" },
      { Host: "other.example.com", "X-Forwarded-Host": "other.example.com" },
      { "X-Forwarded-Proto": "http", "X-Forwarded-Port": "8080" },
      { "X-Forwarded-For": "10.0.0.1, 203.0.113.9", "X-Real-Ip": "203.0.113.10" }
    ]) {
      assert.deepStrictEqual(await this.originOf(gateway, headers), expected, JSON.stringify(headers));
    }
    // Without the fields of the platform: the host of the request, no client address
    assert.deepStrictEqual(
      await this.originOf({ identity: { sourceIp: "garbage" } }, { Host: "api.example.com", "X-Real-Ip": "10.0.0.1" }),
      { origin: "https://api.example.com", forwarded: [] }
    );
    assert.deepStrictEqual(await this.originOf(undefined, undefined), { origin: "https://localhost", forwarded: [] });
  }

  @test
  async originFromALoadBalancer() {
    const elb = { elb: { targetGroupArn: "arn" } };
    // The balancer writes after what the client sent
    assert.deepStrictEqual(
      await this.originOf(elb, {
        host: "api.example.com",
        "x-forwarded-for": "10.0.0.1, 203.0.113.9",
        "x-forwarded-proto": "https, http",
        "x-forwarded-port": "443, 8080",
        "x-forwarded-host": "other.example.com"
      }),
      { origin: "http://api.example.com:8080", clientIp: "203.0.113.9", forwarded: [] }
    );
    // The headers as lists of values, when the target group is set so
    assert.deepStrictEqual(
      await this.originOf(elb, undefined, {
        multiValueHeaders: {
          host: ["api.example.com"],
          "x-forwarded-for": ["10.0.0.1", "203.0.113.9"],
          "x-forwarded-proto": ["https"],
          "x-forwarded-port": ["443"],
          cookie: ["a=1", "b=2"]
        }
      }),
      { origin: "https://api.example.com", clientIp: "203.0.113.9", forwarded: [] }
    );
    assert.deepStrictEqual(await this.originOf(elb, { host: "api.example.com" }), {
      origin: "https://api.example.com",
      forwarded: []
    });
    assert.deepStrictEqual(await this.originOf(elb, { host: "api.example.com", "x-forwarded-proto": "http" }), {
      origin: "http://api.example.com",
      forwarded: []
    });
    assert.deepStrictEqual(this.handler["lowercaseHeaders"]({ Cookie: ["a=1", "b=2"], "X-List": ["1", "2"] }), {
      cookie: "a=1; b=2",
      "x-list": "1, 2"
    });
  }

  @test
  async originFromATrustedProxy() {
    this.handler = this.registerService(
      new LambdaServer("LambdaServer", new LambdaServerParameters().load({ trustedProxies: "192.0.2.0/24" }))
    ).resolve();
    const gateway = { domainName: "origin.example.com", identity: { sourceIp: "192.0.2.10" } };
    const headers = {
      "X-Forwarded-For": "198.51.100.4, 192.0.2.10",
      // The proxy may pass on what its client sent
      "X-Forwarded-Host": "other.example.com",
      "X-Forwarded-Proto": "https",
      "X-Forwarded-Port": "8443",
      "X-Public-Host": "www.example.com"
    };
    const expected = {
      origin: "https://origin.example.com",
      clientIp: "198.51.100.4",
      forwarded: ["x-forwarded-for", "x-forwarded-proto"]
    };
    assert.deepStrictEqual(await this.originOf(gateway, headers), expected);
    // The host only comes from the header configured for it
    this.handler.getParameters().hostHeader = "X-Public-Host";
    assert.deepStrictEqual(await this.originOf(gateway, headers), {
      ...expected,
      origin: "https://www.example.com",
      forwarded: [...expected.forwarded, "x-forwarded-host"]
    });
    this.handler.getParameters().hostHeader = undefined;
    // The header of CloudFront is only read when it is configured: a distribution may pass on the one of its viewer
    const viewer = {
      "X-Forwarded-For": "198.51.100.4, 192.0.2.10",
      "CloudFront-Forwarded-Proto": "http",
      "X-Forwarded-Proto": "https",
      "X-Forwarded-Port": "443"
    };
    assert.strictEqual((await this.originOf(gateway, viewer)).origin, "https://origin.example.com");
    this.handler.getParameters().schemeHeader = "CloudFront-Forwarded-Proto";
    assert.strictEqual((await this.originOf(gateway, viewer)).origin, "http://origin.example.com");
    this.handler.getParameters().hostHeader = "X-Public-Host";
    // Another peer is not trusted
    gateway.identity.sourceIp = "198.51.100.7";
    assert.deepStrictEqual(await this.originOf(gateway, { ...headers, ...viewer }), {
      origin: "https://origin.example.com",
      clientIp: "198.51.100.7",
      forwarded: []
    });
  }

  @test
  async aMalformedHostIsRefused() {
    const event = { httpMethod: "GET", path: "/route/origin", requestContext: { elb: {} } };
    const request = (host: string) => this.handler.handleRequest({ ...event, headers: { host } }, this.context);
    assert.strictEqual((await request("api.example.com/@other.example.com")).statusCode, 400);
    assert.strictEqual((await request("api.example.com")).statusCode, 200);
    // Only the refusals of the origin are answered so
    const failing = vi.spyOn(this.handler as any, "createHttpContext").mockImplementation(() => {
      throw new Error("unexpected");
    });
    await assert.rejects(() => request("api.example.com"), /unexpected/);
    failing.mockRestore();
  }

  @test
  async queryOfALoadBalancerWithListsOfValues() {
    const res = await this.handler.handleRequest(
      {
        httpMethod: "GET",
        path: "/route/string",
        requestContext: { elb: {} },
        multiValueHeaders: { host: ["api.example.com"] },
        multiValueQueryStringParameters: { test: ["Plop"] }
      },
      this.context
    );
    assert.strictEqual(res.body, "CodeCoveragePlop");
  }

  @test
  async bodyIsDecodedAndLimited() {
    this.handler = this.registerService(
      new LambdaServer("LambdaServer", new LambdaServerParameters().load({ requestLimit: "1K" }))
    ).resolve();
    const post = async (body: any, isBase64Encoded?: boolean) => {
      const res = await this.handler.handleRequest(
        { httpMethod: "POST", path: "/route/body", headers: {}, body, isBase64Encoded },
        this.context
      );
      return res.statusCode === 200 ? JSON.parse(res.body) : res.statusCode;
    };
    assert.strictEqual(new LambdaServerParameters().load({}).requestLimit, 10 * 1024 * 1024);
    assert.deepStrictEqual(await post("hello"), { text: "hello", size: 5 });
    assert.deepStrictEqual(await post(Buffer.from("hello").toString("base64"), true), { text: "hello", size: 5 });
    assert.deepStrictEqual(await post(null), { none: true });
    assert.deepStrictEqual(await post(null, true), { none: true });
    assert.strictEqual((await post("x".repeat(1024))).size, 1024);
    assert.strictEqual(await post("x".repeat(1025)), 413);
    // The limit is on the decoded body
    assert.strictEqual((await post(Buffer.alloc(1024, "x").toString("base64"), true)).size, 1024);
    assert.strictEqual(await post(Buffer.alloc(1025, "x").toString("base64"), true), 413);
  }

  @test
  async launchGuardAndAllowlist() {
    // API Gateway events with httpMethod must not trigger handleLaunch
    await this.handler.handleRequest(
      {
        httpMethod: "POST",
        command: "launch",
        service: "DebugMailer",
        method: "send",
        args: ["injected"]
      },
      this.context
    );
    assert.strictEqual(this.getMailer().sent.length, 0);

    // Lifecycle / private methods are blocked
    this.handler.getParameters().allowedLaunchServices = ["DebugMailer"];
    for (const method of ["init", "_private", "constructor"]) {
      await assert.rejects(
        () => this.handler.handleRequest({ command: "launch", service: "DebugMailer", method, args: [] }, undefined),
        WebdaError.Forbidden
      );
    }
    assert.strictEqual(this.getMailer().sent.length, 0);
  }

  @test
  async launchIsRefusedByDefault() {
    const launch = (service: any = "DebugMailer", method: any = "send") =>
      this.handler.handleRequest({ command: "launch", service, method, args: ["sent"] }, undefined);
    const refused = async (list: any, value: string, method?: string) => {
      this.handler.getParameters().allowedLaunchServices = list;
      const [log] = await this.logs("ERROR", () =>
        // The caller is not told what is allowed
        assert.rejects(() => launch("DebugMailer", method), {
          message: `The launch of DebugMailer.${method ?? "send"} is not allowed`
        })
      );
      assert.ok(log.endsWith(`set "allowedLaunchServices": ${value} on the service "LambdaServer"`), log);
    };
    assert.strictEqual(this.handler.getParameters().allowedLaunchServices, undefined);
    await refused(undefined, '["DebugMailer.send"]');
    // The value to set keeps what is already allowed
    await refused(["Other"], '["Other","DebugMailer.send"]');
    await refused(["DebugMailer.send"], '["DebugMailer.send","DebugMailer.getName"]', "getName");
    // Neither a list nor the value that allows everything
    for (const wrong of ["DebugMailer", "*", ["*"], ["DebugMailer.*"], []]) {
      this.handler.getParameters().allowedLaunchServices = wrong as any;
      await assert.rejects(() => launch(), WebdaError.Forbidden, JSON.stringify(wrong));
    }
    assert.deepStrictEqual(this.getMailer().sent, []);
    // A method, a service, everything
    for (const right of [["DebugMailer.send"], ["DebugMailer"], LAUNCH_ANY_SERVICE] as any[]) {
      this.handler.getParameters().allowedLaunchServices = right;
      await launch();
      await assert.rejects(() => launch(["DebugMailer"]), WebdaError.Forbidden);
      await assert.rejects(() => launch("DebugMailer", ["send"]), WebdaError.Forbidden);
    }
    assert.deepStrictEqual(this.getMailer().sent, ["sent", "sent", "sent"]);
    await assert.rejects(() => launch("constructor", "assign"), WebdaError.NotFound);
  }

  /**
   * Add a service that runs jobs
   * @param name - its name
   * @returns the service
   */
  addJobs(name: string): AsyncJobService {
    return this.registerService(new AsyncJobService(name, new AsyncJobServiceParameters().load({})));
  }

  @test
  async aRefusedJobIsReported() {
    const refuse = vi.spyOn(this.addJobs("Jobs"), "refuseJob").mockResolvedValue();
    const launch = (service: string, method: string, args?: any[]) =>
      assert.rejects(
        () => this.handler.handleRequest({ command: "launch", service, method, args }, undefined),
        WebdaError.Forbidden
      );
    const job = { JOB_ID: "job" };
    await launch("DebugMailer", "runAsyncOperationAction", [job]);
    await launch("Jobs", "worker", [job]);
    assert.strictEqual(refuse.mock.calls.length, 0);
    await launch("Jobs", "runAsyncOperationAction", [job]);
    await launch("Jobs", "runAsyncOperationAction");
    const reason = "The launch of Jobs.runAsyncOperationAction is not allowed";
    assert.deepStrictEqual(refuse.mock.calls, [
      [job, reason],
      [undefined, reason]
    ]);
  }

  @test
  async theSecretOfAJobIsNotLogged() {
    this.handler.getParameters().allowedLaunchServices = ["DebugMailer.send"];
    const args = [{ JOB_SECRET_KEY: "the-secret" }];
    const logs = await this.logs("INFO", async () => {
      await this.handler.handleRequest({ command: "launch", service: "DebugMailer", method: "send", args }, undefined);
    });
    assert.ok(logs.some(log => log.includes("Executing send on DebugMailer")));
    assert.ok(!logs.some(log => log.includes("the-secret")));
  }

  @test
  async theStartTellsWhichJobsAreRefused() {
    const start = (params: any) =>
      this.logs("WARN", async () => {
        await new LambdaServer("Api", new LambdaServerParameters().load(params)).init();
      });
    assert.deepStrictEqual(await start({}), []);
    // The LambdaCaller can be in another application
    this.addJobs("Jobs");
    const [warning, ...others] = await start({});
    assert.match(
      warning,
      /of another one.*set "allowedLaunchServices": \["Jobs.runAsyncOperationAction"\] on the service "Api"/
    );
    assert.deepStrictEqual(others, []);
    // Chosen by the application
    assert.deepStrictEqual(await start({ allowedLaunchServices: [] }), []);
  }

  /**
   * Run fn capturing the logs of a level
   * @param level - the level
   * @param fn - the function to run
   * @returns the lines
   */
  async logs(level: string, fn: () => Promise<void>): Promise<string[]> {
    const memoryLogger = new MemoryLogger(useWorkerOutput(), "INFO");
    try {
      await fn();
    } finally {
      memoryLogger.close();
    }
    return memoryLogger
      .getLogs()
      .filter(m => m.log?.level === level)
      .map(m => m.log!.args.map(arg => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  }
}

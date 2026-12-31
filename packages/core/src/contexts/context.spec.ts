import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Readable } from "stream";
import * as WebdaQL from "@webda/ql";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { getDefaultResponseHeaders, WebContext } from "./webcontext";
import { OperationContext } from "./operationcontext";
import { HttpContext } from "./httpcontext";
import { Session } from "../session/session";
import { UnpackedConfiguration } from "../application/iconfiguration";
import { SimpleOperationContext } from "./simplecontext";
import { WebdaAsyncStorageTest } from "../test/asyncstorage";
import { setApplication } from "../application/hooks";
import { setCore } from "../core/hooks";
import { setContextUpdate, canUpdateContext, isWebContext } from "./icontext";
import { UnknownSession } from "../session/session";
import { CookieOptions } from "../session/cookie";
import { runWithContext, useContext } from "./execution";
import { GlobalContext } from "./globalcontext";
import { Ident } from "../models/ident.model";
import * as WebdaError from "../errors/errors";

export class WebContextMock extends WebContext {
  constructor(httpContext: HttpContext) {
    super(httpContext);
  }
}

export class OperationContextMock extends OperationContext {}

@suite
class ContextAppTest extends WebdaAsyncStorageTest {
  @test
  async copyContext() {
    const httpContext = new HttpContext("test.webda.io", "GET", "/");
    httpContext.setBody(Buffer.from("Plop"));
    const context = new WebContextMock(httpContext);
    const newCtx = await SimpleOperationContext.fromContext(context);
    assert.deepStrictEqual(newCtx.getSession(), context.getSession());
    assert.strictEqual((await newCtx.getRawInput()).toString(), "Plop");
  }

  ctx: WebContext;

  async beforeEach() {
    // Mocks
    setApplication({
      getCurrentConfiguration: () => {
        return this.getTestConfiguration();
      }
    } as any);
    setCore({
      getLocales: () => ["es-ES", "en", "fr-FR"],
      getService: (name: string) => {
        if (name === "SessionManager") {
          return {
            save: async () => {},
            load: async () => {
              return {
                getProxy: () => {}
              };
            }
          };
        }
      }
    } as any);
    this.ctx = new WebContextMock(new HttpContext("test.webda.io", "GET", "/"));
  }

  getTestConfiguration(): UnpackedConfiguration {
    return {
      version: 4,
      parameters: {
        locales: ["es-ES", "en", "fr-FR"],
        ignoreBeans: true
      }
    };
  }

  @test
  async sanitize() {
    const context = await this.ctx;
    let input = "";
    context.getRawInputAsString = async () => {
      return input;
    };
    input = JSON.stringify({ q: "Inject <script>alert('plop')</script> > = != HTML" });
    assert.deepStrictEqual(await context.getInput({ raw: true }), JSON.parse(input));
    assert.deepStrictEqual((await context.getInput()).q, "Inject  &gt; = != HTML");
    assert.strictEqual(WebdaQL.unsanitize("plop &gt; &lt;"), "plop > <");
  }

  @test
  async cov() {
    // Get the last lines
    this.ctx = new WebContextMock(new HttpContext("test.webda.io", "GET", "/uritemplate/plop"));
    this.ctx.setParameters({ id: "plop" });
    assert.strictEqual(this.ctx.getParameters().id, "plop");
    assert.strictEqual(this.ctx.getHttpContext()!.getPortNumber(), 80);
    this.ctx.setExtension("mine", "plop");
    assert.strictEqual(this.ctx.getExtension("mine"), "plop");
    // @ts-ignore
    assert.strictEqual(this.ctx.getParameters(), this.ctx.parameters);
    // @ts-ignore
    this.ctx.session = undefined;
    assert.strictEqual(this.ctx.getSession(), undefined);
    assert.strictEqual(this.ctx._promises.length, 0);
    this.ctx.addAsyncRequest((async () => {})());
    assert.strictEqual(this.ctx._promises.length, 1);

    // @ts-ignore
    this.ctx._ended = true;
    await this.ctx.end();

    this.ctx.getHttpContext()!.setBody(undefined);
    assert.strictEqual(await this.ctx.getRequestBody(), undefined);
    this.ctx.getHttpContext()!.setBody("");
    assert.strictEqual(await this.ctx.getRequestBody(), undefined);

    // @ts-ignore
    this.ctx._ended = false;
    // @ts-ignore
    this.ctx.statusCode = 204;
    const stream = await this.ctx.getOutputStream();
    stream.write("plop");
    await this.ctx.end();
    assert.strictEqual(this.ctx.statusCode, 200);
    // @ts-ignore
    this.ctx._body = undefined;
    stream.write("ppop", () => {});

    assert.strictEqual(this.ctx.hasFlushedHeaders(), false);
    this.ctx.setFlushedHeaders();
    assert.strictEqual(this.ctx.hasFlushedHeaders(), true);
    this.ctx.setFlushedHeaders(false);
    assert.strictEqual(this.ctx.hasFlushedHeaders(), false);
    assert.strictEqual(this.ctx.getResponseCode(), 200);
  }

  @test
  simpleOperationContext() {
    const ctx = new SimpleOperationContext();
    const session = new Session();
    ctx.setSession(session);
    assert.strictEqual(session, ctx.getSession());
  }

  @test
  async pipe() {
    this.ctx.statusCode = 204;
    await this.ctx.init();
    const stream = Readable.from(Buffer.from("Plop"));
    this.ctx.setHeader("x-plop", "1");
    const prom = new Promise((resolve, reject) => {
      stream.on("close", resolve);
      stream.on("error", reject);
    });
    stream.pipe(await this.ctx.getOutputStream());
    await prom;
    assert.throws(() => this.ctx.setHeader("x-plop", "2"), /Headers have been sent already/);
    await this.ctx.end();
    assert.throws(() => this.ctx.setHeader("x-plop", "3"), /Headers have been sent already/);
    assert.strictEqual(this.ctx.statusCode, 200);
    assert.strictEqual(this.ctx.getResponseBody().toString(), "Plop");
  }

  @test
  async getInputError() {
    let i = 0;
    this.ctx.getRawInputAsString = async () => {
      if (i++ === 0) {
        throw new Error("Error");
      }
      return "";
    };
    // A body that cannot be read is not an absent one
    await assert.rejects(() => this.ctx.getInput(), /^Error: Error$/);
    assert.strictEqual(await this.ctx.getInput(), undefined);
  }

  @test
  async getInputUnsupportedCharset() {
    const ctx = new WebContextMock(
      new HttpContext("test.webda.io", "POST", "/", "http", 80, {
        "content-type": "application/json; charset=foo"
      }).setBody('{"a":1}')
    );
    await assert.rejects(
      () => ctx.getInput(),
      (err: any) => err instanceof WebdaError.UnsupportedMediaType && err.getResponseCode() === 415
    );
    const latin1 = new WebContextMock(
      new HttpContext("test.webda.io", "POST", "/", "http", 80, {
        "content-type": "application/json; charset=ISO-8859-1"
      }).setBody(Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xe9, 0x22, 0x7d]))
    );
    assert.deepStrictEqual(await latin1.getInput(), { a: "é" });
  }

  @test
  async multipartInput() {
    const ctx = new WebContextMock(
      new HttpContext("test.webda.io", "POST", "/", "http", 80, {
        "content-type": "multipart/form-data; boundary=----X"
      }).setBody('------X\r\nContent-Disposition: form-data; name="file"\r\n\r\nraw\r\n------X--\r\n')
    );
    let parsed = false;
    ctx.getRawInputAsString = async () => {
      parsed = true;
      return "";
    };
    // A multipart body is never JSON: return the default without reading or logging it
    assert.strictEqual(await ctx.getInput(), undefined);
    assert.deepStrictEqual(await ctx.getInput({ defaultValue: {} }), {});
    assert.strictEqual(parsed, false);
  }

  @test
  async binaryInput() {
    for (const type of ["application/octet-stream", "image/png", "audio/ogg", "video/mp4", "font/woff2"]) {
      const ctx = new WebContextMock(
        new HttpContext("test.webda.io", "POST", "/", "http", 80, { "content-type": type }).setBody("\x89PNG")
      );
      let parsed = false;
      ctx.getRawInputAsString = async () => {
        parsed = true;
        return "";
      };
      // A binary body is never JSON: return the default without reading or logging it
      assert.deepStrictEqual(await ctx.getInput({ defaultValue: {} }), {}, type);
      assert.strictEqual(parsed, false, type);
    }
  }

  @test
  async invalidInputIsKnown() {
    const ctx = new SimpleOperationContext();
    await ctx.init();
    // No input at all
    assert.strictEqual(await ctx.getInput(), undefined);
    assert.strictEqual(ctx.hasInvalidInput(), false);
    ctx.setInput(Buffer.from("{"));
    assert.strictEqual(await ctx.getInput(), undefined);
    assert.strictEqual(ctx.hasInvalidInput(), true);
    ctx.clearInput();
    assert.strictEqual(ctx.hasInvalidInput(), false);
  }

  @test
  async oversizedInputIsNotCut() {
    const ctx = new SimpleOperationContext().setInput(Buffer.from("12345"));
    assert.strictEqual((await ctx.getRawInput(5)).toString(), "12345");
    await assert.rejects(
      () => ctx.getRawInput(4),
      (err: any) => err.getResponseCode() === 413
    );
  }

  @test
  async invalidJsonInputIsNotLogged() {
    const memory = new MemoryLogger(useWorkerOutput(), "TRACE");
    try {
      this.ctx.getRawInputAsString = async () => "secret-body{";
      assert.strictEqual(await this.ctx.getInput(), undefined);
      const logs = memory.getLogs().map(l => JSON.stringify(l.log));
      assert.ok(
        logs.some(l => l.includes("WARN") && l.includes("not valid JSON")),
        "the invalid body is reported"
      );
      assert.ok(!logs.some(l => l.includes("secret-body")), "the body is never logged");
    } finally {
      memory.close();
    }
  }

  @test
  async nullInput() {
    this.ctx.getRawInputAsString = async () => {
      return '{"test": null, "plop": 12}';
    };
    assert.deepStrictEqual(await this.ctx.getInput(), { test: null, plop: 12 });
  }

  @test
  getRequest() {
    // Need to finish this
    const req = this.ctx.getRequest();
    // cov
    req.setTimeout(1, () => {});
  }

  @test
  getResponseSize() {
    // @ts-ignore
    this.ctx._body = "PLOP";
    assert.strictEqual(this.ctx.getResponseSize(), 4);
    // @ts-ignore
    this.ctx._body = "Rémi";
    assert.strictEqual(this.ctx.getResponseSize(), 5);
  }

  @test
  async webContextDefaults() {
    const { PassThrough } = await import("node:stream");
    let ctx = new WebContext(new HttpContext("test.webda.io", "GET", "/"));
    // Nothing written yet
    assert.strictEqual(ctx.getResponseSize(), undefined);
    ctx.statusCode = undefined;
    assert.strictEqual(ctx.getResponseCode(), 200);
    // An error status is kept when its body is streamed
    ctx.writeHead(404, {});
    (await ctx.getOutputStream()).write("Not here");
    await ctx.end();
    assert.strictEqual(ctx.statusCode, 404);
    assert.strictEqual(ctx.getResponseBody().toString(), "Not here");

    // A response without status is a 200
    const heads: number[] = [];
    const response: any = new PassThrough();
    response.writeHead = (code: number) => heads.push(code);
    ctx = new WebContext(new HttpContext("test.webda.io", "GET", "/"), response);
    ctx.statusCode = undefined;
    await ctx.flushHeaders();
    assert.deepStrictEqual(heads, [200]);

    // Without http context there is no session to load
    ctx = new WebContext(undefined);
    await ctx.init();
    assert.strictEqual(ctx.getHttpContext(), undefined);
    assert.strictEqual(ctx.getSession(), undefined);

    // Without SessionManager the session is just not saved
    setCore({ getService: () => undefined } as any);
    ctx = new WebContext(new HttpContext("test.webda.io", "GET", "/"));
    ctx.newSession();
    await ctx.saveSession();
    assert.strictEqual(ctx["_sessionSaved"], true);
  }

  @test
  getAbsoluteUrl() {
    let ctx = new HttpContext("test.webda.io", "GET", "/uritemplate/plop", "http", 80, {
      cookie: "PHPSESSID=298zf09hf012fh2; csrftoken=u32t4o3tb3gg43; _gat=1"
    });
    assert.strictEqual(ctx.getAbsoluteUrl("/test"), "http://test.webda.io/test");
    const cookies = ctx.getCookies();
    assert.strictEqual(cookies.PHPSESSID, "298zf09hf012fh2");
    assert.strictEqual(cookies.csrftoken, "u32t4o3tb3gg43");
    assert.strictEqual(cookies._gat, "1");
    ctx = new HttpContext("test.webda.io", "GET", "/uritemplate/plop", "https", 80);
    assert.strictEqual(ctx.getAbsoluteUrl(), "https://test.webda.io:80/uritemplate/plop");
    ctx = new HttpContext("test.webda.io", "GET", "/uritemplate/plop", "http", 443);
    assert.strictEqual(ctx.getAbsoluteUrl("/test"), "http://test.webda.io:443/test");
    ctx = new HttpContext("test.webda.io", "GET", "/uritemplate/plop", "http", 18080);
    assert.strictEqual(ctx.getAbsoluteUrl(), "http://test.webda.io:18080/uritemplate/plop");
    ctx = new HttpContext("test.webda.io", "GET", "/uritemplate/plop", "https", 443);
    assert.strictEqual(ctx.getAbsoluteUrl("/test"), "https://test.webda.io/test");
    assert.strictEqual(ctx.getAbsoluteUrl("ftp://test"), "ftp://test");
    assert.strictEqual(ctx.getAbsoluteUrl("test/ftp://test"), "https://test.webda.io/test/ftp://test");
    assert.strictEqual(ctx.getAbsoluteUrl("https://www.loopingz.com"), "https://www.loopingz.com");
    ctx.setPrefix("/plop/");
    assert.strictEqual(ctx.prefix, "/plop");
  }

  @test
  expressCompatibility() {
    this.ctx = new WebContextMock(new HttpContext("test.webda.io", "GET", "/uritemplate/plop"));
    assert.strictEqual(this.ctx.statusCode, 204);
    assert.strictEqual(this.ctx.status(403), this.ctx);
    assert.strictEqual(this.ctx.statusCode, 403);
    this.ctx = new WebContextMock(new HttpContext("test.webda.io", "GET", "/uritemplate/plop"));
    assert.strictEqual(this.ctx.statusCode, 204);
    assert.strictEqual(this.ctx.json({ plop: "test" }), this.ctx);
    assert.strictEqual(this.ctx.getResponseBody(), '{"plop":"test"}');
    assert.strictEqual(this.ctx.statusCode, 200);
  }

  @test
  async redirect() {
    this.ctx.init();
    this.ctx.redirect("https://www.loopingz.com");
    assert.strictEqual(this.ctx.getResponseHeaders().Location, "https://www.loopingz.com");
    assert.strictEqual(this.ctx.statusCode, 302);
  }
  @test
  async binaryOutputKeepsItsBytes() {
    const create = async () =>
      new WebContext(new HttpContext("test.webda.io", "GET", "/uri")).init() as Promise<WebContext>;
    const bytes = Buffer.from([0x89, 0x50, 0xff, 0x00, 0xc3]);
    const written = await create();
    written.write(bytes);
    assert.strictEqual(written.getOutput(), bytes.toString());
    await written.end();
    assert.deepStrictEqual(written.getResponseBody(), bytes);
    const streamed = await create();
    streamed.setHeader("Content-Type", "image/png");
    ((await streamed.getOutputStream()) as any).write(bytes);
    await streamed.end();
    assert.deepStrictEqual(Buffer.from(streamed.getResponseBody() as any), bytes);
    assert.strictEqual(streamed.getResponseHeaders()["Content-Type"], "image/png");
    const text = await create();
    text.write(Buffer.from("h\u00e9"));
    await text.end();
    assert.strictEqual(text.getResponseBody(), "h\u00e9");
  }

  @test
  async generic() {
    this.ctx.init();
    // @ts-ignore
    this.ctx.session = undefined;
    assert.strictEqual(this.ctx.getCurrentUserId(), undefined);
    this.ctx._cookie = undefined;
    this.ctx.cookie("test", "plop");
    this.ctx.cookie("test2", "plop2");
    assert.strictEqual(this.ctx._cookie["test"].value, "plop");
    assert.strictEqual(this.ctx._cookie["test2"].value, "plop2");
    this.ctx.writeHead(undefined, {
      test: "plop"
    });
    assert.strictEqual(this.ctx.getResponseHeaders()["test"], "plop");
    this.ctx.setHeader("X-Webda", "HEAD");
    this.ctx.setHeader("X-Webda2", "HEAD");
    this.ctx.setHeader("X-Webda2", undefined);
    assert.strictEqual(this.ctx.getResponseHeaders()["X-Webda"], "HEAD");
    assert.strictEqual(this.ctx.getResponseHeaders()["X-Webda2"], undefined);
    this.ctx.write(400);
    assert.strictEqual(this.ctx.getResponseBody(), "400");
    // @ts-ignore
    Object.observe = (obj, callback) => {
      callback([
        {
          name: "_changed"
        }
      ]);
      // @ts-ignore
      assert.strictEqual(this.ctx.session.changed, false);
      callback([
        {
          name: "zzz"
        }
      ]);
      // @ts-ignore
      assert.strictEqual(this.ctx.session.changed, true);
    };
    this.ctx.getSession();
    // @ts-ignore
    Object.observe = undefined;
    assert.notStrictEqual(await this.ctx.getOutputStream(), undefined);
  }

  @test
  defaultLocale() {
    assert.strictEqual(this.ctx.getLocale(), "es-ES");
  }

  @test
  approxLocale() {
    // @ts-ignore
    this.ctx.getHttpContext().getHeaders()["accept-language"] = "en-US;q=0.6,en;q=0.4,es;q=0.2";
    assert.strictEqual(this.ctx.getLocale(), "en");
  }

  @test
  exactLocale() {
    // @ts-ignore
    this.ctx.getHttpContext().getHeaders()["accept-language"] = "fr-FR,fr;q=0.8,en-US;q=0.6,en;q=0.4,es;q=0.2";
    assert.strictEqual(this.ctx.getLocale(), "fr-FR");
  }

  @test
  fallbackLocale() {
    // @ts-ignore
    this.ctx.getHttpContext().getHeaders()["accept-language"] = "zn-CH,zn;q=0.8,en-US;q=0.6,en;q=0.4,es;q=0.2";
    assert.strictEqual(this.ctx.getLocale(), "en");
  }

  @test
  async operationContext() {
    let ctx = new OperationContextMock();
    assert.strictEqual(ctx.getCurrentUserId(), undefined);
    assert.strictEqual(await ctx.getRawInputAsString(), "");
    assert.strictEqual((await ctx.getRawInput()).toString(), "");
    assert.strictEqual(ctx.getRawStream(), undefined);
    ctx.createStream();
    ctx.writeHead(200, { test: "plip" });
    ctx.setHeader("test", "plip");
    (await ctx.getOutputStream()).write("plop");
    assert.strictEqual(ctx.getOutput(), "plop");
    // Reading the output does not empty it, and what is written later is added
    assert.strictEqual(ctx.getOutput(), "plop");
    (await ctx.getOutputStream()).write("!");
    assert.strictEqual(ctx.getOutput(), "plop!");
    ctx.resetResponse();
    assert.strictEqual(ctx.getOutput(), undefined);

    // cov
    const http = new HttpContext("test.webda.io", "GET", "/");
    ctx = new WebContextMock(http);
    // Read by a check, then by the transport, then sent
    assert.strictEqual(ctx.getResponseBody(), false);
    (await ctx.getOutputStream()).write("streamed");
    assert.strictEqual(ctx.getOutput(), "streamed");
    assert.strictEqual(ctx.getResponseBody().toString(), "streamed");
    await ctx.end();
    assert.strictEqual(ctx.getResponseBody(), "streamed");
    ctx = new WebContextMock(http);
    await ctx.getRawInput();
    ctx.getRawStream();
  }

  @test
  async operationContextParameterDeprecated() {
    const ctx = new OperationContextMock();
    ctx.setParameters({ foo: "bar", num: 42 });
    // Test deprecated parameter() method
    assert.strictEqual(ctx.parameter("foo"), "bar");
    assert.strictEqual(ctx.parameter("num"), 42);
    assert.strictEqual(ctx.parameter("missing"), undefined);
    assert.strictEqual(ctx.parameter("missing", "default"), "default");
  }

  @test
  async operationContextWrite() {
    const ctx = new OperationContextMock();
    // Write with undefined/null returns false
    assert.strictEqual(ctx.write(undefined), false);
    assert.strictEqual(ctx.write(null), false);
    assert.strictEqual(ctx.getOutput(), undefined);
    // A falsy value is a value
    for (const [value, written] of [
      [0, "0"],
      [false, "false"],
      ["", ""]
    ] as const) {
      ctx.resetResponse();
      assert.strictEqual(ctx.write(value as any), true);
      assert.strictEqual(ctx.getOutput(), written);
    }
    ctx.resetResponse();
    // Write an object
    assert.strictEqual(ctx.write({ key: "value" }), true);
    assert.ok(ctx.getOutput().includes("key"));
    // Write a string
    ctx.resetResponse();
    ctx.write("hello");
    assert.strictEqual(ctx.getOutput(), "hello");
    // Write appends strings
    ctx.write(" world");
    assert.strictEqual(ctx.getOutput(), "hello world");
    // Write a buffer
    ctx.resetResponse();
    ctx.write(Buffer.from("buf"));
    assert.strictEqual(ctx.getOutput(), "buf");
  }

  @test
  async operationContextClearInput() {
    const ctx = new OperationContextMock();
    ctx.clearInput();
    const input = await ctx.getInput();
    assert.deepStrictEqual(input, {});
  }

  @test
  async operationContextReinit() {
    const ctx = new OperationContextMock();
    // reinit clears _sanitized and recreates the stream
    ctx["_sanitized"] = { cached: true };
    ctx.reinit();
    assert.strictEqual(ctx["_sanitized"], undefined);
  }

  @test
  async operationContextNewSession() {
    const ctx = new OperationContextMock();
    const session = ctx.newSession();
    assert.ok(session instanceof Session);
    assert.strictEqual(ctx.getSession(), session);
  }

  @test
  async operationContextSetSession() {
    const ctx = new OperationContextMock();
    const session = new Session();
    session.userId = "test-user";
    ctx.setSession(session);
    assert.strictEqual(ctx.getCurrentUserId(), "test-user");
  }

  @test
  async operationContextAddAsyncRequest() {
    const ctx = new OperationContextMock();
    assert.strictEqual(ctx._promises.length, 0);
    ctx.addAsyncRequest(Promise.resolve());
    assert.strictEqual(ctx._promises.length, 1);
  }

  @test
  contextUpdateFunctions() {
    // Test setContextUpdate and canUpdateContext
    assert.strictEqual(canUpdateContext(), false);
    setContextUpdate(true);
    assert.strictEqual(canUpdateContext(), true);
    setContextUpdate(false);
    assert.strictEqual(canUpdateContext(), false);
  }

  @test
  isWebContextFunction() {
    // Test isWebContext with a proper WebContext
    const http = new HttpContext("test.webda.io", "GET", "/");
    const webCtx = new WebContextMock(http);
    assert.strictEqual(isWebContext(webCtx), true);

    // Test with an OperationContext (not a web context)
    const opCtx = new OperationContextMock();
    assert.strictEqual(isWebContext(opCtx), false);
  }

  @test
  async contextFlushHeaders() {
    // Use a WebContext which has hasFlushedHeaders
    const http = new HttpContext("test.webda.io", "GET", "/");
    const ctx = new WebContextMock(http);
    assert.strictEqual(ctx["flushed"], false);
    await ctx.flushHeaders();
    assert.strictEqual(ctx["flushed"], true);
    // Calling again should be a no-op
    await ctx.flushHeaders();
    assert.strictEqual(ctx["flushed"], true);
  }

  @test
  async contextSetHeaderAfterFlush() {
    const ctx = new OperationContextMock();
    ctx.setHeader("X-Test", "value");
    assert.strictEqual(ctx.getResponseHeaders()["X-Test"], "value");
    await ctx.flushHeaders();
    assert.throws(() => ctx.setHeader("X-After", "fail"), /Headers have been sent already/);
  }

  @test
  async contextWriteHead() {
    const ctx = new OperationContextMock();
    ctx.writeHead(200, { "Content-Type": "application/json", "X-Custom": "val" });
    assert.strictEqual(ctx.getResponseHeaders()["Content-Type"], "application/json");
    assert.strictEqual(ctx.getResponseHeaders()["X-Custom"], "val");
  }

  @test
  async contextEnd() {
    const ctx = new OperationContextMock();
    let resolved = false;
    ctx.addAsyncRequest(
      new Promise(resolve =>
        setTimeout(() => {
          resolved = true;
          resolve(undefined);
        }, 10)
      )
    );
    await ctx.end();
    assert.ok(resolved, "Should wait for all promises");
  }

  @test
  isGlobalContext() {
    const ctx = new OperationContextMock();
    assert.strictEqual(ctx.isGlobalContext(), false);
  }

  @test
  async pipelineWithoutOptions() {
    const ctx = new OperationContextMock();
    ctx.createStream();
    const readable = Readable.from(Buffer.from("pipeline-test"));
    await ctx.pipeline(readable);
    assert.ok(ctx.getOutput().includes("pipeline-test"));
  }

  @test
  async registerPromise() {
    const ctx = new OperationContextMock();
    let called = false;
    ctx.registerPromise(
      new Promise<void>(resolve => {
        called = true;
        resolve();
      })
    );
    assert.strictEqual(ctx._promises.length, 1);
    await ctx.end();
    assert.ok(called);
  }
}

@suite
class SessionTest {
  @test
  sessionBasic() {
    const session = new UnknownSession();
    assert.strictEqual(session.isDirty(), false);
    assert.strictEqual(session.isLogged(), false);
  }

  @test
  sessionLogin() {
    const session = new UnknownSession();
    session.login("user1", "ident1");
    assert.strictEqual(session.isLogged(), true);
    assert.strictEqual(session.userId, "user1");
    assert.strictEqual(session.identUsed, "ident1");
  }

  @test
  sessionLogout() {
    const session = new UnknownSession();
    session.login("user1", "ident1");
    session.roles = ["admin"];
    session.logout();
    assert.strictEqual(session.isLogged(), false);
    assert.strictEqual(session.userId, undefined);
    assert.strictEqual(session.identUsed, undefined);
    assert.strictEqual(session.roles, undefined);
  }

  @test
  sessionProxy() {
    const session = new UnknownSession().getProxy();
    assert.strictEqual(session.isDirty(), false);
    session.customField = "value";
    assert.strictEqual(session.isDirty(), true);
    assert.strictEqual(session.customField, "value");
  }

  @test
  sessionProxyTracksObjectAccess() {
    const session = new UnknownSession().getProxy();
    session.nested = { key: "val" };
    assert.strictEqual(session.isDirty(), true);
    // Accessing an object property returns a proxy
    const nested = session.nested;
    assert.strictEqual(nested.key, "val");
  }

  @test
  sessionProxyLoginLogout() {
    const session = new UnknownSession().getProxy();
    session.login("u1", "i1");
    assert.ok(session.isLogged());
    assert.ok(session.isDirty());
    session.logout();
    assert.ok(!session.isLogged());
  }
}

@suite
class PendingSessionContextTest {
  @test
  async pendingMfaIsNotTheUser() {
    const ctx = new SimpleOperationContext(undefined as any);
    const session = new Session();
    session.login("u1", "u1@x.com:email", { mfa: "pending" });
    ctx.setSession(session);
    assert.strictEqual(ctx.getCurrentUserId(), undefined);
    assert.strictEqual(await ctx.getCurrentUser(), undefined);
    // An ident owned by u1 (canAct only reads the owner)
    const ident = { _user: "u1", canAct: Ident.prototype.canAct };
    assert.notStrictEqual(await ident.canAct(ctx, "get"), true);
    // Once the second factor is verified the session acts as the user
    session.mfa = "verified";
    assert.strictEqual(ctx.getCurrentUserId(), "u1");
    assert.strictEqual(await ident.canAct(ctx, "get"), true);
  }
}

@suite
class CookieOptionsTest {
  @test
  defaults() {
    const opts = new CookieOptions({});
    assert.strictEqual(opts.httpOnly, true);
    assert.strictEqual(opts.path, "/");
    assert.strictEqual(opts.sameSite, "lax");
    assert.strictEqual(opts.name, "webda");
    assert.strictEqual(opts.maxAge, 86400 * 7);
  }

  @test
  customValues() {
    const opts = new CookieOptions({
      httpOnly: false,
      path: "/api",
      sameSite: "strict",
      name: "mysession",
      maxAge: 3600
    });
    assert.strictEqual(opts.httpOnly, false);
    assert.strictEqual(opts.path, "/api");
    assert.strictEqual(opts.sameSite, "strict");
    assert.strictEqual(opts.name, "mysession");
    assert.strictEqual(opts.maxAge, 3600);
  }

  @test
  withHttpContext() {
    const httpCtx = new HttpContext("test.webda.io", "GET", "/", "https", 443);
    const opts = new CookieOptions({}, httpCtx);
    // secure should be true for https
    assert.strictEqual(opts.secure, true);
  }

  @test
  withHttpContextHttp() {
    const httpCtx = new HttpContext("test.webda.io", "GET", "/", "http", 80);
    const opts = new CookieOptions({}, httpCtx);
    assert.strictEqual(opts.secure, false);
  }

  @test
  domainTrue() {
    const httpCtx = new HttpContext("test.webda.io", "GET", "/", "https", 443);
    const opts = new CookieOptions({ domain: true }, httpCtx);
    assert.strictEqual(opts.domain, "test.webda.io");
  }

  @test
  domainString() {
    const httpCtx = new HttpContext("test.webda.io", "GET", "/", "https", 443);
    const opts = new CookieOptions({ domain: "example.com" }, httpCtx);
    assert.strictEqual(opts.domain, "example.com");
  }

  @test
  domainUndefined() {
    const opts = new CookieOptions({});
    assert.strictEqual(opts.domain, undefined);
  }

  @test
  maxAgeString() {
    const opts = new CookieOptions({ maxAge: "1h" as any });
    assert.strictEqual(opts.maxAge, 3600);
  }

  @test
  secureExplicitOverride() {
    const httpCtx = new HttpContext("test.webda.io", "GET", "/", "http", 80);
    const opts = new CookieOptions({ secure: true }, httpCtx);
    assert.strictEqual(opts.secure, true);
  }
}

@suite
class ExecutionContextTest {
  @test
  runWithContextSync() {
    const ctx = new OperationContextMock();
    const result = runWithContext(ctx, () => {
      const current = useContext();
      return current === ctx;
    });
    assert.strictEqual(result, true);
  }

  @test
  async runWithContextAsync() {
    const ctx = new OperationContextMock();
    const result = await runWithContext(ctx, async () => {
      const current = useContext();
      return current === ctx;
    });
    assert.strictEqual(result, true);
  }

  @test
  useContextReturnsGlobalWhenNotInScope() {
    // Outside runWithContext, useContext returns the global context
    const ctx = useContext();
    assert.ok(ctx);
    assert.strictEqual(ctx.isGlobalContext(), true);
  }

  @test
  async getInputStripsDangerousKeys() {
    const ctx = new WebContextMock(new HttpContext("test.webda.io", "POST", "/test"));
    ctx.getHttpContext().setBody('{"constructor":"bad","prototype":"bad","safe":"ok"}');
    const res = await ctx.getInput();
    assert.strictEqual(res.safe, "ok");
    assert.strictEqual(Object.prototype.hasOwnProperty.call(res, "constructor"), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(res, "prototype"), false);
  }
}

@suite
class GlobalContextTest {
  @test
  isGlobalContext() {
    const ctx = new GlobalContext();
    assert.strictEqual(ctx.isGlobalContext(), true);
  }

  @test
  getCurrentUserId() {
    const ctx = new GlobalContext();
    assert.strictEqual(ctx.getCurrentUserId(), "system");
  }

  @test
  getCurrentUser() {
    const ctx = new GlobalContext();
    assert.strictEqual(ctx.getCurrentUser(), undefined);
  }

  @test
  getSession() {
    const ctx = new GlobalContext();
    assert.deepStrictEqual(ctx.getSession(), {});
  }

  @test
  getOutputStream() {
    const ctx = new GlobalContext();
    assert.throws(() => ctx.getOutputStream(), /You cannot write to a global context/);
  }

  @test
  async additionalContextCoverage() {
    const { PassThrough, Readable, Transform } = await import("node:stream");
    const { EventEmitter } = await import("node:events");
    const { Context, IOperationContext } = await import("./icontext.js");
    const { RestStreamingOperationContext } = await import("./restcontext.js");

    // HttpContext.getRawBodyAsString non-RangeError and getRawBody Readable error
    const httpCtx = new HttpContext("test.webda.io", "POST", "/");
    await assert.rejects(
      () =>
        httpCtx.getRawBodyAsString(1024, 1000, {
          toString() {
            throw new TypeError("bad encoding object");
          }
        } as any),
      /bad encoding object/
    );
    const errStream = new Readable({
      read() {
        this.destroy(new Error("stream read error"));
      }
    });
    httpCtx.setBody(errStream);
    await assert.rejects(() => httpCtx.getRawBody(), /stream read error/);

    // Context / IOperationContext base methods (setExtension, end, init, flushHeaders twice, pipeline, parameter)
    const opCtx = new SimpleOperationContext();
    assert.strictEqual(await Context.prototype.init.call(opCtx), opCtx);
    assert.strictEqual(Context.prototype.setExtension.call(opCtx, "extKey", "extVal"), opCtx);
    assert.strictEqual(Context.prototype.getExtension.call(opCtx, "extKey"), "extVal");
    assert.strictEqual(IOperationContext.prototype.parameter.call(opCtx, "missing", "defVal"), "defVal");
    await Context.prototype.end.call(opCtx);
    await opCtx.end();
    await opCtx.flushHeaders();

    // pipeline with transform stream + PipelineOptions
    const upper = new Transform({
      transform(chunk, _enc, cb) {
        cb(null, Buffer.from(chunk.toString().toUpperCase()));
      }
    });
    await opCtx.pipeline(Readable.from(["hello"]), upper, { signal: new AbortController().signal });
    assert.strictEqual(opCtx.getOutput(), "HELLO");

    // pipeline premature close vs error on output stream
    for (const code of ["ERR_STREAM_PREMATURE_CLOSE", "EOTHER"]) {
      const customCtx = new SimpleOperationContext();
      const fakeOut = new PassThrough();
      customCtx.getOutputStream = async () => fakeOut as any;
      const src = new PassThrough();
      const p = customCtx.pipeline(src);
      const err: any = new Error("out error");
      err.code = code;
      setImmediate(() => fakeOut.emit("error", err));
      if (code === "ERR_STREAM_PREMATURE_CLOSE") {
        await p;
      } else {
        await assert.rejects(p, /out error/);
      }
    }

    // WebContext.isEnded and end() with non-WritableStreamBuffer (with and without _body)
    for (const bodyText of ["some-body", ""]) {
      const pt = new PassThrough();
      const wctx = new WebContext(new HttpContext("test.webda.io", "GET", "/"), pt);
      if (bodyText) {
        (wctx as any)._body = bodyText;
      }
      assert.strictEqual(wctx.isEnded(), undefined);
      await wctx.end();
      assert.ok(wctx.isEnded());
    }

    // RestStreamingOperationContext HTTP/2 header filtering, custom header, keepAlive error catch, and waitForDrain error
    const fakeRes: any = Object.assign(new EventEmitter(), {
      req: { httpVersionMajor: 2 },
      writableEnded: false,
      destroyed: false,
      writeHead: () => {},
      write: () => false,
      end: () => {}
    });
    const streamOut = new RestStreamingOperationContext(
      new HttpContext("test.webda.io", "GET", "/"),
      fakeRes,
      "sse",
      undefined,
      5,
      { "Transfer-Encoding": "chunked" },
      []
    );
    streamOut.setHeader("X-Custom", "1");
    streamOut.setHeader("Connection", "keep-alive");
    await streamOut.begin();
    streamOut["sendChunk"]({ a: 1 });
    const drainPromise = streamOut["waitForDrain"](new AbortController().signal);
    setImmediate(() => fakeRes.emit("error", new Error("res write error")));
    await assert.rejects(drainPromise, /res write error/);
    streamOut.stopKeepAlive();

    // startKeepAlive when begin() rejects
    const failStreamOut = new RestStreamingOperationContext(
      new HttpContext("test.webda.io", "GET", "/"),
      fakeRes,
      "sse",
      undefined,
      5
    );
    failStreamOut.setExtension("operationStreaming", true);
    (failStreamOut as any).begin = () => Promise.reject(new Error("begin failed"));
    failStreamOut.startKeepAlive();
    await new Promise(r => setTimeout(r, 15));
    failStreamOut.stopKeepAlive();
  }
}

@suite
class OperationContextStreamsTest {
  @test
  async rawInputOfAnEmptyBodyIsTheDefaultValue() {
    const ctx = new OperationContextMock();
    ctx.getRawInputAsString = async () => "";
    assert.deepStrictEqual(await ctx.getInput({ raw: true, defaultValue: '{"empty":true}' } as any), { empty: true });
  }

  @test
  async resetResponseKeepsAStreamItDoesNotOwn() {
    const { PassThrough } = await import("node:stream");
    const stream = new PassThrough();
    const ctx: any = new OperationContextMock(stream);
    ctx.write("discarded");
    ctx.resetResponse();
    assert.strictEqual(ctx._stream, stream);
    assert.strictEqual(ctx.getOutput(), undefined);
  }

  @test
  async pipelineSettlesWhenTheClientGoesAway() {
    const { PassThrough } = await import("node:stream");
    const ctx = new OperationContextMock();
    const output = new PassThrough();
    ctx.getOutputStream = async () => output as any;
    const source = new PassThrough();
    const sent = ctx.pipeline(source);
    source.write("partial");
    // Closed without having finished: the response is not sent to its end
    setImmediate(() => output.destroy());
    await sent;
    assert.ok(source.destroyed, "the source is released");
  }

  @test
  async pipelineRejectsWhenATransformFails() {
    const { PassThrough, Transform } = await import("node:stream");
    const ctx = new OperationContextMock();
    const output = new PassThrough();
    ctx.getOutputStream = async () => output as any;
    const source = new PassThrough();
    const failing = new Transform({
      transform(_chunk, _enc, cb) {
        cb(new Error("transform failed"));
      }
    });
    const sent = ctx.pipeline(source, failing);
    source.write("data");
    await assert.rejects(sent, /transform failed/);
    assert.ok(source.destroyed, "the source is released");
    // What happens to the output afterwards changes nothing
    output.destroy();
  }

  @test
  async pipelineReleasesItsSourcesWhenTheOutputIsAlreadyClosed() {
    const { PassThrough } = await import("node:stream");
    const closed = new PassThrough();
    closed.destroy();
    await new Promise(resolve => closed.once("close", resolve));
    // An HTTP/2 response only tells it through its stream
    const http2Response = Object.assign(new PassThrough(), { stream: closed });
    for (const output of [closed, http2Response]) {
      const ctx = new OperationContextMock();
      ctx.getOutputStream = async () => output as any;
      const source = new PassThrough();
      const transform = new PassThrough();
      await ctx.pipeline(source, transform);
      assert.ok(source.destroyed && transform.destroyed, "the sources are released");
    }
  }

  @test
  async pipelineReleasesASourceThatATransformDoesNotReadToItsEnd() {
    const { PassThrough, Transform } = await import("node:stream");
    const ctx = new OperationContextMock();
    const output = new PassThrough();
    output.resume();
    ctx.getOutputStream = async () => output as any;
    const source = new PassThrough();
    const head = new Transform({
      transform(chunk, _enc, cb) {
        this.push(chunk);
        this.push(null);
        cb();
      }
    });
    source.write("first");
    await ctx.pipeline(source, head);
    assert.ok(output.writableFinished, "the response is complete");
    assert.ok(source.destroyed, "the source is released");
  }

  @test
  async pipelineReleasesItsSourcesWhenTheHeadersFail() {
    const { PassThrough } = await import("node:stream");
    const ctx = new OperationContextMock();
    ctx.getOutputStream = async () => {
      throw new Error("headers failed");
    };
    const source = new PassThrough();
    await assert.rejects(ctx.pipeline(source), /headers failed/);
    assert.ok(source.destroyed, "the source is released");
  }

  @test
  async pipelineRejectsWhenASourceFailsBeforeTheOutputIsReady() {
    const { PassThrough } = await import("node:stream");
    const ctx = new OperationContextMock();
    const source = new PassThrough();
    ctx.getOutputStream = async () => {
      source.destroy(new Error("source failed"));
      await new Promise(resolve => source.once("close", resolve));
      return new PassThrough() as any;
    };
    await assert.rejects(ctx.pipeline(source), /source failed/);
  }

  @test
  async pipelineRejectsWhenASourceClosesBeforeItsEnd() {
    const { PassThrough } = await import("node:stream");
    const premature = Object.assign(new Error("Premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" });
    // With the error of a truncated source too: only the one of the output means that the client left
    for (const [err, expected] of [
      [undefined, /closed before its end/],
      [premature, /Premature close/]
    ] as [Error | undefined, RegExp][]) {
      const ctx = new OperationContextMock();
      ctx.getOutputStream = async () => new PassThrough() as any;
      const source = new PassThrough();
      const sent = ctx.pipeline(source);
      source.write("partial");
      setImmediate(() => source.destroy(err));
      await assert.rejects(sent, expected);
    }
    // Closed before the pipeline starts
    const ctx = new OperationContextMock();
    ctx.getOutputStream = async () => new PassThrough() as any;
    const source = new PassThrough();
    source.destroy();
    await new Promise(resolve => source.once("close", resolve));
    await assert.rejects(ctx.pipeline(source), /closed before its end/);
  }

  @test
  defaultResponseHeaders() {
    const http = new HttpContext("test.webda.io", "GET", "/");
    const https = new HttpContext("test.webda.io", "GET", "/", "https", 443);
    const base = {
      "Cache-Control": "private",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "SAMEORIGIN",
      "Referrer-Policy": "strict-origin-when-cross-origin"
    };
    assert.deepStrictEqual(getDefaultResponseHeaders(http), base);
    assert.deepStrictEqual(getDefaultResponseHeaders(), base);
    assert.deepStrictEqual(getDefaultResponseHeaders(https), {
      ...base,
      "Strict-Transport-Security": "max-age=15552000"
    });
    // A browser would refuse plain HTTP on every port of the machine
    for (const host of ["localhost", "app.localhost"]) {
      assert.deepStrictEqual(getDefaultResponseHeaders(new HttpContext(host, "GET", "/", "https", 443)), base);
    }
    // A configured header replaces the default whatever its case, an empty one removes it
    const configured = {
      "x-frame-options": "DENY",
      "Referrer-Policy": "",
      "strict-transport-security": "max-age=60; includeSubDomains",
      "X-Custom": "1"
    };
    assert.deepStrictEqual(getDefaultResponseHeaders(https, configured), {
      "Cache-Control": "private",
      "X-Content-Type-Options": "nosniff",
      "x-frame-options": "DENY",
      "strict-transport-security": "max-age=60; includeSubDomains",
      "X-Custom": "1"
    });
    assert.strictEqual(getDefaultResponseHeaders(http, configured)["strict-transport-security"], undefined);
    assert.strictEqual(
      getDefaultResponseHeaders(https, { "Strict-Transport-Security": "" })["Strict-Transport-Security"],
      undefined
    );

    // The context of any transport has them, and a header of the response replaces the default with its name
    const ctx = new WebContext(https);
    ctx.setHeader("cache-control", "no-store");
    ctx.setHeader("X-FRAME-OPTIONS", "DENY");
    assert.deepStrictEqual(ctx.getResponseHeaders(), {
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Strict-Transport-Security": "max-age=15552000",
      "cache-control": "no-store",
      "X-FRAME-OPTIONS": "DENY"
    });
  }

  @test
  async pipelineThroughATransformWithoutOptions() {
    const { Transform } = await import("node:stream");
    const ctx = new OperationContextMock();
    const upper = new Transform({
      transform(chunk, _enc, cb) {
        cb(null, Buffer.from(chunk.toString().toUpperCase()));
      }
    });
    await ctx.pipeline(Readable.from(["hello"]), upper);
    assert.strictEqual(ctx.getOutput(), "HELLO");
  }
}

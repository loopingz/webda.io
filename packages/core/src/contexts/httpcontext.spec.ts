import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Readable } from "stream";
import { getBodyTimeout, getCharset, HttpContext } from "./httpcontext.js";
import { UnsupportedMediaType } from "../errors/errors.js";

export class FakeReadable extends Readable {
  _read() {}
}
@suite
class HttpContextTest {
  @test
  lowerCaseHeader() {
    const ctx = new HttpContext("test.webda.io", "GET", "/test", "http", 80, {
      "X-Test": "weBda",
      other: ["head1", "head2"],
      cookie: ["", ""]
    });
    assert.strictEqual(ctx.getHeader("X-Test"), "weBda");
    assert.strictEqual(ctx.getHeader("X-Test"), ctx.getHeader("x-test"));
    assert.strictEqual(ctx.getPort(), "");
    assert.strictEqual(ctx.getUniqueHeader("other"), "head2");
    // An empty last value falls back to the default
    assert.strictEqual(ctx.getUniqueHeader("cookie", "none"), "none");
  }

  @test
  async bodyErrorAfterTimeoutIsIgnored() {
    const ctx = new HttpContext("test.webda.io", "POST", "/test", "http", 80, {});
    const body = new FakeReadable();
    ctx.setBody(body);
    await assert.rejects(
      () => ctx.getRawBody(1024, 10),
      (err: any) => err.message === "Request timeout" && err.statusCode === 408
    );
    // The request already failed: a late error of its stream is not reported again
    assert.doesNotThrow(() => body.emit("error", new Error("socket closed")));
  }

  @test
  async urlObject() {
    let urlObject = new URL("https://test.webda.io/mypath/is/long?search=1&test=2");
    let ctx = new HttpContext("test.webda.io", "GET", "/mypath/is/long?search=1&test=2", "https", 443);
    assert.strictEqual(ctx.getHost(), urlObject.host);
    assert.strictEqual(ctx.getHostName(), urlObject.hostname);
    assert.strictEqual(ctx.getPathName(), urlObject.pathname);
    assert.strictEqual(ctx.getHref(), urlObject.href);
    assert.strictEqual(ctx.getProtocol(), urlObject.protocol);
    assert.strictEqual(ctx.getPort(), urlObject.port);
    assert.strictEqual(ctx.getPortNumber(), 443);
    assert.strictEqual(ctx.getSearch(), urlObject.search);
    assert.strictEqual(ctx.getOrigin(), urlObject.origin);
    urlObject = new URL("http://test.webda.io:8800/mypath");
    ctx = new HttpContext("test.webda.io", "GET", "/mypath", "http", 8800);
    assert.strictEqual(ctx.getHost(), urlObject.host);
    assert.strictEqual(ctx.getHostName(), urlObject.hostname);
    assert.strictEqual(ctx.getPathName(), urlObject.pathname);
    assert.strictEqual(ctx.getHref(), urlObject.href);
    assert.strictEqual(ctx.getProtocol(), urlObject.protocol);
    assert.strictEqual(ctx.getPort(), urlObject.port);
    assert.strictEqual(ctx.getPortNumber(), 8800);
    assert.strictEqual(ctx.getSearch(), urlObject.search);
    assert.strictEqual(ctx.getOrigin(), urlObject.origin);
    // Hash is not sent to server so no need in HttpContext (@see https://developer.mozilla.org/en-US/docs/Web/API/URL/hash)
    // Username and password would endup in a header no in the url
  }

  @test
  prefix() {
    const ctx = new HttpContext("test.webda.io", "GET", "/prod/test/plop?x=1", "https", 443);
    assert.strictEqual(ctx.getRelativeUri(), "/prod/test/plop?x=1");
    ctx.setPrefix("/prod/");
    assert.strictEqual(ctx.prefix, "/prod");
    assert.strictEqual(ctx.getUrl(), "/prod/test/plop?x=1");
    assert.strictEqual(ctx.getRelativeUri(), "/test/plop?x=1");
    // Absolute url of the request keeps the prefix
    assert.strictEqual(ctx.getAbsoluteUrl(), "https://test.webda.io/prod/test/plop?x=1");
    assert.strictEqual(ctx.getHref(), "https://test.webda.io/prod/test/plop?x=1");
    // Application relative urls get the prefix so they resolve behind the gateway
    assert.strictEqual(ctx.getAbsoluteUrl("/auth/callback"), "https://test.webda.io/prod/auth/callback");
    assert.strictEqual(ctx.getAbsoluteUrl("auth"), "https://test.webda.io/prod/auth");
    assert.strictEqual(ctx.getAbsoluteUrl("http://other.io/x"), "http://other.io/x");
    // Prefix only matches on a path boundary
    const other = new HttpContext("test.webda.io", "GET", "/production/test", "https", 443);
    other.setPrefix("/prod");
    assert.strictEqual(other.getRelativeUri(), "/production/test");
    const root = new HttpContext("test.webda.io", "GET", "/prod", "https", 443);
    root.setPrefix("/prod");
    assert.strictEqual(root.getRelativeUri(), "/");
    const rootQuery = new HttpContext("test.webda.io", "GET", "/prod?x=1", "https", 443);
    rootQuery.setPrefix("/prod");
    assert.strictEqual(rootQuery.getRelativeUri(), "/?x=1");
  }

  @test
  async stream() {
    const ctx = new HttpContext("test.webda.io", "GET", "/test", "http", 80, {
      "X-Test": "weBda"
    });
    ctx.setBody("Test");
    // Next line is just for cov
    ctx.setClientIp("127.0.0.1").getClientIp();
    const stream = ctx.getRawStream();
    ctx.setBody(stream);
    ctx.getRawStream();
    assert.strictEqual(await ctx.getRawBodyAsString(), "Test");
    // @ts-ignore
    ctx.getHeaders()["content-type"] = "application/json";
    assert.strictEqual(await ctx.getRawBodyAsString(), "Test");
    // @ts-ignore
    ctx.getHeaders()["content-type"] = "application/json; charset=foo";
    await assert.rejects(
      () => ctx.getRawBodyAsString(),
      (err: any) => err instanceof UnsupportedMediaType && err.getResponseCode() === 415
    );
  }

  /**
   * Create a context with a streamed body and a content-type
   * @param body - the raw body
   * @param contentType - the content-type header
   * @returns the context
   */
  ctxWithBody(body: Buffer, contentType?: string): HttpContext {
    const ctx = new HttpContext(
      "test.webda.io",
      "POST",
      "/test",
      "http",
      80,
      contentType ? { "content-type": contentType } : {}
    );
    ctx.setBody(Readable.from([body]));
    return ctx;
  }

  @test
  async charsets() {
    const utf8 = Buffer.from("café ✓");
    for (const charset of ["UTF-8", '"utf-8"', "utf8", " Utf-8 "]) {
      assert.strictEqual(
        await this.ctxWithBody(utf8, `application/json; charset=${charset}`).getRawBodyAsString(),
        "café ✓",
        charset
      );
    }
    assert.strictEqual(
      await this.ctxWithBody(
        Buffer.from([0x63, 0x61, 0x66, 0xe9]),
        "text/plain; charset=iso-8859-1"
      ).getRawBodyAsString(),
      "café"
    );
    assert.strictEqual(
      await this.ctxWithBody(Buffer.from([0x82, 0xa0]), "text/plain; charset=shift_jis").getRawBodyAsString(),
      "あ"
    );
    // Explicit encoding overrides the header
    assert.strictEqual(
      await this.ctxWithBody(Buffer.from([0x63, 0x61, 0x66, 0xe9]), "text/plain; charset=utf-8").getRawBodyAsString(
        undefined,
        undefined,
        "latin1"
      ),
      "café"
    );
    // BOM is stripped
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')]);
    const str = await this.ctxWithBody(bom, "application/json").getRawBodyAsString();
    assert.strictEqual(str, '{"a":1}');
    assert.deepStrictEqual(JSON.parse(str), { a: 1 });
    // No body
    const empty = new HttpContext("test.webda.io", "GET", "/test", "http", 80);
    assert.strictEqual(await empty.getRawBodyAsString(), "");
    // Unsupported charset
    await assert.rejects(
      () => this.ctxWithBody(utf8, "text/plain; charset=foo").getRawBodyAsString(),
      (err: any) =>
        err instanceof UnsupportedMediaType &&
        err.getResponseCode() === 415 &&
        /Unsupported charset 'foo'/.test(err.message)
    );
  }

  @test
  getCharset() {
    assert.strictEqual(getCharset(), undefined);
    assert.strictEqual(getCharset(""), undefined);
    assert.strictEqual(getCharset("application/json"), undefined);
    assert.strictEqual(getCharset("application/json; boundary=x"), undefined);
    assert.strictEqual(getCharset("application/json; charset=utf-8"), "utf-8");
    assert.strictEqual(getCharset("application/json;charset=UTF-8"), "UTF-8");
    assert.strictEqual(getCharset("application/json; CharSet = utf-8 ; foo=bar"), "utf-8");
    assert.strictEqual(getCharset('application/json; foo=bar; charset="iso-8859-1"'), "iso-8859-1");
    assert.strictEqual(getCharset('application/json; charset=" utf-8 "'), "utf-8");
    assert.strictEqual(getCharset("application/json; charset="), undefined);
  }

  @test
  async oversize() {
    const ctx = new HttpContext("test.webda.io", "GET", "/test", "http", 80, {
      "X-Test": "weBda"
    });
    ctx.setBody("Test".repeat(1024));
    const stream = ctx.getRawStream();
    ctx.setBody(stream);
    await assert.rejects(() => ctx.getRawBody(128), /Request oversized/);
  }

  @test
  async bodyThatCannotBeRead() {
    const context = (stream: Readable) => new HttpContext("test.webda.io", "POST", "/test", "http", 80).setBody(stream);
    const aborted = (err: any) => err.message === "Request aborted" && err.getResponseCode() === 400;
    // The client leaves, seen as an error or as the end of the stream
    for (const leave of [
      (stream: Readable) => stream.destroy(Object.assign(new Error("aborted"), { code: "ECONNRESET" })),
      (stream: Readable) => stream.destroy()
    ]) {
      const stream = new FakeReadable();
      const ctx = context(stream);
      const reads = [ctx.getRawBody(), ctx.getRawBody()];
      leave(stream);
      for (const read of reads) await assert.rejects(read, aborted);
      // Known at once by the next reader
      await assert.rejects(() => ctx.getRawBody(), aborted);
      await assert.rejects(() => context(stream).getRawBody(), aborted, "a stream already gone");
    }
    // An HTTP/2 request that its client resets can end as a complete one
    const reset = Object.assign(new FakeReadable(), { aborted: true });
    const cut = context(reset).getRawBody();
    reset.push(Buffer.from("{}"));
    reset.push(null);
    await assert.rejects(cut, aborted);
    // Any other failure is reported as it is
    const failing = new FakeReadable();
    const read = context(failing).getRawBody();
    failing.destroy(new Error("disk failure"));
    await assert.rejects(read, /disk failure/);
  }

  @test
  async oversizeManyChunks() {
    const ctx = new HttpContext("test.webda.io", "POST", "/test", "http", 80);
    // 64 chunks of 4 bytes: each chunk is small, the total is over the limit
    const stream = new FakeReadable();
    ctx.setBody(stream);
    const promise = assert.rejects(
      ctx.getRawBody(128),
      (err: any) => /Request oversized/.test(err.message) && err.getResponseCode() === 413
    );
    for (let i = 0; i < 64 && !stream.destroyed; i++) {
      stream.push(Buffer.from("Test"));
      await new Promise(resolve => setImmediate(resolve));
    }
    await promise;
    // Not read anymore
    assert.ok(stream.isPaused());
    // Under the limit is fine
    const ok = new HttpContext("test.webda.io", "POST", "/test", "http", 80);
    ok.setBody(Readable.from(Array.from({ length: 32 }, () => Buffer.from("Test"))));
    assert.strictEqual((await ok.getRawBody(128)).length, 128);
  }

  @test
  async bodyGivenWholeIsLimited() {
    const oversized = (err: any) => err.getResponseCode() === 413;
    const context = (body: any, options?: any) =>
      new HttpContext("test.webda.io", "POST", "/", "http", 80).setBody(body, options);
    for (const body of ["x".repeat(129), Buffer.alloc(129, "x"), { text: "x".repeat(129) }]) {
      const ctx = context(body, { limit: 128 });
      await assert.rejects(() => ctx.getRawBody(), oversized);
      await assert.rejects(() => ctx.getRawBodyAsString(), oversized);
      // A call that accepts more reads it, then it is read for everybody, as a stream
      assert.ok((await ctx.getRawBody(1000)).length > 128);
      assert.ok((await ctx.getRawBody()).length > 128);
    }
    assert.strictEqual((await context("x".repeat(128), { limit: 128 }).getRawBody()).length, 128);
    assert.strictEqual(await context(undefined, { limit: 128 }).getRawBody(), undefined);
    // The default limit applies when none is given
    await assert.rejects(() => context(Buffer.alloc(10 * 1024 * 1024 + 1)).getRawBody(), oversized);
  }

  @test
  async aBiggerLimitReadsTheRest() {
    const text = "0123456789".repeat(20000);
    const oversized = (err: any) => err.getResponseCode() === 413;
    for (const headers of [{}, { "content-length": String(text.length) }]) {
      const ctx = new HttpContext("test.webda.io", "POST", "/test", "http", 80, headers);
      ctx.setBody(
        Readable.from([Buffer.from(text.slice(0, 1000)), Buffer.from(text.slice(1000))], { objectMode: false })
      );
      await assert.rejects(() => ctx.getRawBody(100), oversized);
      // Not with the same limit, a smaller one, or one that is still too small
      for (const limit of [100, 50, 500]) await assert.rejects(() => ctx.getRawBody(limit), oversized);
      // Two readers at once, and one with a limit that is too small
      const reads = await Promise.allSettled([500, text.length, text.length].map(limit => ctx.getRawBody(limit)));
      assert.strictEqual(reads[0].status, "rejected");
      for (const read of reads.slice(1)) {
        assert.strictEqual((read as PromiseFulfilledResult<Buffer>).value.toString(), text);
      }
    }
    // What is not a size does not remove the limit
    for (const limit of ["abc", -1, NaN] as any[]) {
      const ctx = new HttpContext("test.webda.io", "POST", "/test", "http", 80);
      ctx.setBody(Readable.from([Buffer.alloc(10 * 1024 * 1024 + 1)]));
      await assert.rejects(() => ctx.getRawBody(limit), oversized, String(limit));
    }
  }

  @test
  async bodyTimeouts() {
    const expected: [unknown, number][] = [
      [0, 0],
      ["0", 0],
      [5000, 5000],
      ["5000", 5000],
      [3e9, 2 ** 31 - 1],
      [Infinity, 2 ** 31 - 1],
      [-1, 60000],
      [NaN, 60000],
      ["", 60000],
      ["soon", 60000],
      [null, 60000],
      [undefined, 60000]
    ];
    for (const [value, timeout] of expected) assert.strictEqual(getBodyTimeout(value), timeout, String(value));
    // A body that is not there yet
    for (const timeout of [0, 3e9, -1]) {
      const stream = new FakeReadable();
      const ctx = new HttpContext("test.webda.io", "POST", "/test", "http", 80).setBody(stream, { timeout });
      const read = ctx.getRawBody();
      await new Promise(resolve => setTimeout(resolve, 20));
      stream.push(Buffer.from("late"));
      stream.push(null);
      assert.strictEqual((await read)!.toString(), "late");
    }
  }

  @test
  async timeout() {
    const ctx = new HttpContext("test.webda.io", "GET", "/test", "http", 80, {
      "X-Test": "weBda"
    });
    const str = new FakeReadable();
    ctx.setBody(str);
    await assert.rejects(() => ctx.getRawBody(undefined, 100), /Request timeout/);
  }

  @test
  async httpServerContextAndRedirectUnit() {
    const { HttpServer } = await import("../services/httpserver.service.js");
    const { EventEmitter } = await import("node:events");
    const dummy: any = Object.create(HttpServer.prototype);
    dummy.getContextFromRequest = async () => undefined;
    let statusWritten = 0;
    let ended = false;
    await dummy.handleWebRequest(
      {} as any,
      {
        headersSent: false,
        writeHead: (code: number) => {
          statusWritten = code;
        },
        end: () => {
          ended = true;
        }
      } as any
    );
    assert.strictEqual(statusWritten, 500);
    assert.strictEqual(ended, true);

    statusWritten = 0;
    ended = false;
    await dummy.handleWebRequest(
      {} as any,
      {
        headersSent: true,
        end: () => {
          ended = true;
        }
      } as any
    );
    assert.strictEqual(statusWritten, 0);
    assert.strictEqual(ended, true);

    const fakeTls = new EventEmitter();
    fakeTls.on("connection", () => {});
    dummy.redirectPlainHttp(fakeTls as any);
    let redirectLocation = "";
    const triggerRedirect = (host?: string, url?: string) => {
      dummy.redirectServer.emit(
        "request",
        { headers: host ? { host } : {}, url },
        {
          writeHead: (_code: number, headers: any) => {
            redirectLocation = headers.Location;
          },
          end: () => {}
        }
      );
    };
    triggerRedirect("example.com:8443", "//admin/login");
    assert.strictEqual(redirectLocation, "https://example.com:8443/admin/login");
    triggerRedirect("evil.com/bad", undefined);
    assert.strictEqual(redirectLocation, "https://localhost/");
    triggerRedirect("example.com:8443", "@evil.com/phish");
    assert.strictEqual(redirectLocation, "https://example.com:8443/");
    // With configured website origins, untrusted Host headers fall back to the first configured host
    dummy.parameters = { website: ["https://allowed.example.com:8443", "regex:.*\\.example\\.com", "http://[invalid"] };
    triggerRedirect("ALLOWED.EXAMPLE.COM:8443", "/dashboard");
    assert.strictEqual(redirectLocation, "https://allowed.example.com:8443/dashboard");
    triggerRedirect("attacker.example.com", "/dashboard");
    assert.strictEqual(redirectLocation, "https://allowed.example.com:8443/dashboard");
    dummy.redirectServer.close();
  }

  @test
  getUniqueHeaderDoesNotMutateHeaders() {
    const ctx = new HttpContext("test.webda.io", "GET", "/", "http", 80, {
      "x-test": ["a", "b"]
    });
    assert.strictEqual(ctx.getUniqueHeader("x-test"), "b");
    assert.strictEqual(ctx.getUniqueHeader("x-test"), "b");
    assert.deepStrictEqual(ctx.getHeader("x-test"), ["a", "b"]);
  }
}

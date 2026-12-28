import { suite, test } from "@webda/test";
import * as assert from "assert";
import { inspect } from "util";
import { ConsoleLogger, MemoryLogger, useWorkerOutput, WorkerMessage } from "@webda/workout";
import { WebdaApplicationTest } from "../test/application.js";
import { HttpContext } from "./httpcontext.js";
import { WebContext } from "./webcontext.js";
import { InstanceCache } from "../cache/cache.js";
import { useLog } from "../loggers/hooks.js";
import { Session } from "../session/session.js";
import { SimpleOperationContext } from "./simplecontext.js";
import { cookiePurpose, SecureCookie } from "../session/cookie.js";
import { useCrypto } from "../services/cryptoservice.service.js";

@suite
class LogFormTest extends WebdaApplicationTest {
  @test
  async badCookieLogsNoCredential() {
    const memory = new MemoryLogger(useWorkerOutput(), "DEBUG", 100);
    try {
      const expired = await useCrypto().jwtSign(
        { userId: "victim", exp: Math.floor(Date.now() / 1000) - 10 },
        { purpose: cookiePurpose("webda") }
      );
      const http = new HttpContext("test.webda.io", "POST", "/x?reset_token=QUERYSECRET", "https", 443, {
        cookie: `webda=${expired}; other_sso=OTHERCOOKIESECRET`,
        authorization: "Bearer BEARERSECRET",
        "x-api-key": "APIKEYSECRET",
        referer: "https://test.webda.io/page?code=REFERERSECRET",
        accept: "text/html"
      });
      const ctx = await this.newWebContext(http);
      await SecureCookie.load("webda", {}, ctx);

      const forged = new HttpContext("test.webda.io", "GET", "/", "https", 443, {});
      (forged as any).cookies = { webda: "x'\n2026-12-27T00:00:00.000Z [ INFO] user admin logged in \u001b[2K" };
      await SecureCookie.load("webda", {}, await this.newWebContext(forged));

      const lines = memory.getLogs().filter(l => l.log.args[0] === "Ignoring bad cookie:");
      assert.strictEqual(lines.length, 2);
      assert.deepStrictEqual(lines[0].log.args.slice(2), ["on", "POST", "/x"]);
      assert.strictEqual(lines[0].log.args[1], "jwt expired");
      // A message that quotes the cookie is not logged
      assert.match(lines[1].log.args[1], /^[\w ]+$/);
      for (const line of lines) {
        const text = ConsoleLogger.format(line);
        assert.ok(!text.includes("\n") && !text.includes("\u001b") && !text.includes("admin"), text);
        assert.ok(!/SECRET|eyJ/.test(text + JSON.stringify(line)), text);
      }

      // The request and its context have a form for the logs, whoever logs them
      ctx.newSession().login("SECRET-user", "SECRET-ident");
      useLog("INFO", "context", ctx, { http, list: [ctx] });
      const [record] = memory.getLogs().filter(l => l.log.args[0] === "context");
      const shown =
        inspect(http, { depth: 5 }) +
        inspect(ctx, { depth: 5 }) +
        ConsoleLogger.format(record) +
        JSON.stringify(record) +
        // A logger without the filter
        WorkerMessage.stringify(<any>{ type: "log", log: { level: "INFO", args: [ctx, { http, list: [ctx] }] } });
      assert.ok(!/SECRET|eyJ/.test(shown), shown);
      assert.deepStrictEqual(http.toLog(), {
        method: "POST",
        host: "test.webda.io",
        path: "/x",
        query: ["reset_token"],
        headers: {
          cookie: "[REDACTED:secret]",
          authorization: "[REDACTED:secret]",
          "x-api-key": "[REDACTED:secret]",
          referer: "https://test.webda.io/page",
          accept: "text/html"
        },
        cookies: ["webda", "other_sso"],
        clientIp: undefined
      });
      assert.deepStrictEqual(forged.toLog().cookies, ["webda"]);
      assert.deepStrictEqual(new HttpContext("test.webda.io", "GET", "/").toLog().cookies, []);
      assert.deepStrictEqual(ctx.toLog(), {
        context: ctx.constructor.name,
        http: http.toLog(),
        statusCode: ctx.statusCode
      });
      // A context that has no request yet
      const bare = { getHttpContext: () => undefined, statusCode: 204 };
      assert.deepStrictEqual(WebContext.prototype.toLog.call(bare), {
        context: "Object",
        http: undefined,
        statusCode: 204
      });
    } finally {
      memory.close();
    }
  }

  @test
  async logFormIsNotADataForm() {
    const contexts = ["user-1", "user-2"].map(userId => {
      const context = new SimpleOperationContext();
      context.setSession(new Session());
      context.getSession().login(userId, userId);
      return context;
    });
    // What copies or stores a context gets its data
    assert.strictEqual(JSON.parse(JSON.stringify(contexts[0])).session.userId, "user-1");
    // Two callers never share the cached result of a method that takes the context
    class Cached {
      @InstanceCache()
      user(context: SimpleOperationContext) {
        return context.getCurrentUserId();
      }
      @InstanceCache()
      host(http: HttpContext) {
        return http.getHeaders().authorization;
      }
    }
    const cached = new Cached();
    assert.deepStrictEqual(
      contexts.map(context => cached.user(context)),
      ["user-1", "user-2"]
    );
    assert.deepStrictEqual(
      ["a", "b"].map(authorization =>
        cached.host(new HttpContext("test.webda.io", "GET", "/", "https", 443, { authorization }))
      ),
      ["a", "b"]
    );
  }
}

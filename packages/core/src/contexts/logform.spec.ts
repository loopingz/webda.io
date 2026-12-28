import { suite, test } from "@webda/test";
import * as assert from "assert";
import { inspect } from "util";
import { ConsoleLogger, MemoryLogger, useWorkerOutput } from "@webda/workout";
import { WebdaApplicationTest } from "../test/application.js";
import { HttpContext } from "./httpcontext.js";
import { WebContext } from "./webcontext.js";
import { SecureCookie } from "../session/cookie.js";
import { useCrypto } from "../services/cryptoservice.service.js";

@suite
class LogFormTest extends WebdaApplicationTest {
  @test
  async badCookieLogsNoCredential() {
    const memory = new MemoryLogger(useWorkerOutput(), "DEBUG", 100);
    try {
      const expired = await useCrypto().jwtSign({ userId: "victim", exp: Math.floor(Date.now() / 1000) - 10 });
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
      const shown =
        inspect(http, { depth: 5 }) + JSON.stringify(http) + inspect(ctx, { depth: 5 }) + JSON.stringify(ctx);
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
}

import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as WebdaError from "./errors.js";
import { InvalidKeyError, ModelNotFoundError } from "@webda/models";
import { QueryCostError } from "@webda/ql";

@suite
class ErrorsTest {
  @test
  isNotFound() {
    assert.strictEqual(WebdaError.isNotFound(new WebdaError.NotFound("gone")), true);
    // The error of a repository on a missing key
    assert.strictEqual(WebdaError.isNotFound(new ModelNotFoundError("k1")), true);
    assert.strictEqual(WebdaError.isNotFound(new WebdaError.Forbidden("no")), false);
    assert.strictEqual(WebdaError.isNotFound(new Error("Not found: k1")), false);
    assert.strictEqual(WebdaError.isNotFound(undefined), false);
    assert.strictEqual(WebdaError.isHttpError(new WebdaError.NotFound("gone")), true);
    assert.strictEqual(WebdaError.isHttpError(new ModelNotFoundError("k1")), true);
    assert.strictEqual(WebdaError.isHttpError(new WebdaError.CodeError("E", "err")), false);
    assert.strictEqual(WebdaError.isHttpError(new Error("boom")), false);
  }

  @test
  status() {
    for (const [err, status, http, client] of [
      [new WebdaError.NotFound("gone"), 404, true, true],
      [new WebdaError.ServiceUnavailable("later"), 503, true, false],
      [new WebdaError.CodeError("E", "err"), 500, false, false],
      // The errors of the models and of the queries are no HttpError
      [new ModelNotFoundError("k1"), 404, true, true],
      [new InvalidKeyError("k1"), 400, true, true],
      [new QueryCostError(50), 400, true, true],
      [new Error("boom"), undefined, false, false],
      [Object.assign(new Error("boom"), { getResponseCode: "400" }), undefined, false, false],
      [{ getResponseCode: () => 400 }, 400, false, false],
      [404, undefined, false, false],
      [undefined, undefined, false, false]
    ] as [unknown, number | undefined, boolean, boolean][]) {
      assert.strictEqual(WebdaError.getErrorStatus(err), status, `${err}`);
      assert.strictEqual(WebdaError.isHttpError(err), http, `${err}`);
      assert.strictEqual(WebdaError.isClientError(err), client, `${err}`);
    }
  }

  @test
  cov() {
    assert.strictEqual(new WebdaError.BadRequest("test").getResponseCode(), 400);
    assert.strictEqual(new WebdaError.CodeError("PLOP", "test").getResponseCode(), 500);
    assert.strictEqual(new WebdaError.CodeError("PLOP", "test").getCode(), "PLOP");
    assert.throws(() => {
      throw new WebdaError.BadRequest("test");
    });
    assert.throws(() => {
      throw new WebdaError.NotImplemented("test");
    });
    assert.throws(() => {
      throw new WebdaError.ServiceUnavailable("test");
    });
    assert.strictEqual(new WebdaError.HttpError("test").code, "HTTP_ERROR");
    new WebdaError.Redirect("test", "http://test.com");
    // http error codes
    const codes = {
      Unauthorized: 401,
      Forbidden: 403,
      NotFound: 404,
      Conflict: 409,
      NotImplemented: 501,
      ServiceUnavailable: 503,
      BadRequest: 400,
      TooManyRequests: 429,
      Gone: 410,
      PreconditionFailed: 412
    };
    for (const code in codes) {
      // @ts-ignore
      const err = new WebdaError[code]("test");
      // @ts-ignore
      assert.strictEqual(err.getResponseCode(), codes[code]);
    }
  }
}

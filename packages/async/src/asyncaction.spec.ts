import {
  HttpContext,
  OperationContext,
  Session,
  SimpleOperationContext,
  useModelMetadata,
  useParameters,
  useRouter,
  useSystem,
  WebdaError
} from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as crypto from "node:crypto";
import { Readable } from "node:stream";
import * as sinon from "sinon";
import { AsyncTest } from "../test/fixture.js";
import { AsyncAction, AsyncOperationAction, AsyncWebdaAction, getActionOperationContext } from "./asyncaction.model.js";

@suite
class AsyncActionTest extends AsyncTest {
  @test
  async testCanAct() {
    const action = await AsyncAction.create(<any>{ uuid: "canact", __secretKey: "test" });
    const context = await this.newContext();
    await assert.rejects(
      () => action.checkAct(context, "get"),
      /This model does not support any action: override canAct/
    );
    await assert.rejects(() => action.checkAct(context, "status"), /Only Job runner can call this action/);
    await assert.rejects(() => action.checkAct(context, "get_binary"), /Only Job runner can call this action/);
    context.getHttpContext()!.headers["x-job-hash"] = "hash";
    context.getHttpContext()!.headers["x-job-time"] = "time";
    await assert.rejects(() => action.checkAct(context, "get_binary"), /Invalid Job HMAC/);
    context.getHttpContext()!.headers["x-job-hash"] = crypto.createHmac("sha256", "test").update("time").digest("hex");
    await action.checkAct(context, "get_binary");
    const verify = sinon.stub(action, "verifyJobRequest").rejects("non-error");
    verify.callsFake(async () => {
      throw "non-error";
    });
    assert.strictEqual(await action.canAct(context, "status"), "non-error");
    verify.restore();
    // A refusal without reason is a plain Forbidden
    const canAct = sinon.stub(action, "canAct").resolves(false);
    await assert.rejects(
      () => action.checkAct(context, "status"),
      (err: any) => err instanceof WebdaError.Forbidden && err.message === "Forbidden"
    );
    canAct.restore();
    assert.strictEqual(context.getExtension("asyncJob"), action);
    await assert.rejects(() => action.statusAction(new OperationContext()), /Only WebContext can call this action/);
  }

  @test
  async constructors() {
    const action = new AsyncAction({ status: "QUEUED" });
    assert.strictEqual(action.type, "AsyncAction");
    assert.strictEqual(action.status, "QUEUED");
    assert.notStrictEqual(action.uuid, undefined);
    assert.strictEqual(action.isInternal(), false);

    const webdaAction = new AsyncWebdaAction("myService", "myMethod", 1, 2);
    assert.strictEqual(webdaAction.type, "AsyncWebdaAction");
    assert.strictEqual(webdaAction.serviceName, "myService");
    assert.strictEqual(webdaAction.method, "myMethod");
    assert.deepStrictEqual(webdaAction.arguments, [1, 2]);
    assert.strictEqual(webdaAction.logLevel, "INFO");
    assert.strictEqual(webdaAction.isInternal(), true);
    // Loading from data keeps the stored values
    const loaded = new AsyncWebdaAction(<any>{ uuid: "loaded", serviceName: "other", logLevel: "DEBUG" });
    assert.strictEqual(loaded.uuid, "loaded");
    assert.strictEqual(loaded.serviceName, "other");
    assert.strictEqual(loaded.logLevel, "DEBUG");

    const ctx = new OperationContext();
    const opAction = new AsyncOperationAction("My.Operation", ctx, "WARN");
    assert.strictEqual(opAction.operationId, "My.Operation");
    // What the job needs is taken from the context, which is not kept
    assert.deepStrictEqual(opAction.context, {});
    assert.strictEqual(opAction.logLevel, "WARN");
    assert.strictEqual(opAction.isInternal(), true);
    assert.strictEqual(new AsyncOperationAction(<any>{ operationId: "Other.Op" }).logLevel, "INFO");
  }

  @test
  async getHookUrl() {
    const action = new AsyncAction({ uuid: "hook" });
    const route = sinon.stub(useRouter(), "getModelUrl").returns("/asyncactions");
    const apiUrl = useParameters().apiUrl;
    try {
      assert.strictEqual(action.getHookUrl(), "http://localhost:18080/asyncactions/hook/status");
      delete useParameters().apiUrl;
      assert.strictEqual(action.getHookUrl(), "/asyncactions/hook/status");
      route.returns(undefined);
      assert.throws(() => action.getHookUrl(), /route is unavailable/);
      action.uuid = undefined;
      assert.throws(() => action.getHookUrl(), /no identifier/);
    } finally {
      route.restore();
      useParameters().apiUrl = apiUrl;
    }
  }

  @test
  statusActionName() {
    // Exposed as {uuid}/status, dispatched to the statusAction method
    for (const model of [AsyncAction, AsyncWebdaAction, AsyncOperationAction]) {
      assert.deepStrictEqual(useModelMetadata(model).Actions, {
        status: { handler: "statusAction", openapi: { hidden: true } }
      });
    }
  }

  @test
  async statusAction() {
    const action = await AsyncAction.create(<any>{ uuid: "status", __secretKey: "secret", status: "RUNNING" });
    const time = Date.now().toString();
    const context = await this.newWebContext(
      new HttpContext("test.webda.io", "POST", "/", "https", 443, {
        "X-Job-Time": time,
        "X-Job-Hash": crypto.createHmac("sha256", "secret").update(time).digest("hex")
      })
    );
    context.getHttpContext().setBody({ status: "SUCCESS", results: { ok: true } });
    await action.statusAction(context);
    const res = JSON.parse(<string>context.getResponseBody());
    assert.strictEqual(res.status, "SUCCESS");
    assert.strictEqual(res.logs, undefined);
    assert.deepStrictEqual((await AsyncAction.ref(action.uuid).get()).results, { ok: true });

    // Stale numeric timestamp is rejected
    const staleTime = (Date.now() - 600_000).toString();
    const staleCtx = await this.newWebContext(
      new HttpContext("test.webda.io", "POST", "/", "https", 443, {
        "X-Job-Time": staleTime,
        "X-Job-Hash": crypto.createHmac("sha256", "secret").update(staleTime).digest("hex")
      })
    );
    await assert.rejects(() => action.checkAct(staleCtx, "status"), /Invalid Job HMAC/);

    // Missing secret key is rejected
    action.__secretKey = "";
    await assert.rejects(() => action.checkAct(context, "status"), /Invalid Job HMAC/);
  }

  @test
  async preservesSessionSecurityContext() {
    const src = new SimpleOperationContext();
    const session = new Session();
    session.login("user-1", "ident-1", { mfa: "verified", mfaAt: 123456 });
    session.scopes = ["My.Operation"];
    session.clientId = "oauth-client-1";
    src.setSession(session);
    src.setInput(Buffer.from(JSON.stringify({ hello: "world" })));

    const stored = new AsyncOperationAction("My.Operation", src).context;
    // A context that never left the process is used as it is
    assert.strictEqual(getActionOperationContext(src), src);
    const restored = getActionOperationContext(JSON.parse(JSON.stringify(stored)), false);
    assert.strictEqual(restored.getSession().userId, "user-1");
    assert.strictEqual(restored.getSession().mfa, "verified");
    assert.strictEqual(restored.getSession().mfaAt, 123456);
    assert.deepStrictEqual(restored.getSession().scopes, ["My.Operation"]);
    assert.strictEqual(restored.getSession().clientId, "oauth-client-1");
    assert.deepStrictEqual(await restored.getInput(), { hello: "world" });
  }

  /**
   * Save an action and read it back, as a worker does
   * @param action - the action
   * @returns the text of the stored context and the context the operation is called with
   */
  async throughStore(action: AsyncOperationAction) {
    await action.save();
    const loaded = await AsyncOperationAction.ref(action.uuid).get();
    return {
      loaded,
      text: JSON.stringify(loaded.context),
      restored: getActionOperationContext(loaded.context, loaded.system)
    };
  }

  @test
  async storesOnlyTheSessionAndTheInput() {
    const session = new Session();
    session.login("user-1", "ident-1");
    session.addTransientAmr("mtls");
    (session as any).role = "hr";
    const body = JSON.stringify({ hello: "world" });

    const simple = new SimpleOperationContext();
    simple.setSession(session);
    simple.setInput(Buffer.from(body));
    simple.setExtension("other", { value: "EXTENSION-CANARY" });

    const http = new HttpContext("test.webda.io", "POST", "/x?code=QUERY-CANARY", "https", 443, {
      cookie: "sid=COOKIE-CANARY",
      authorization: "HEADER-CANARY"
    });
    http.setBody(body);
    const web = await this.newWebContext(http);
    web.setSession(session.getProxy());
    await web.getInput();

    for (const action of [
      new AsyncOperationAction("My.Operation", simple),
      new AsyncOperationAction("My.Operation", web),
      new AsyncOperationAction({ operationId: "My.Operation", context: web })
    ]) {
      assert.deepStrictEqual(Object.keys(action.context).sort(), ["input", "session"]);
      const { restored, text, loaded } = await this.throughStore(action);
      assert.ok(!text.includes("CANARY"), text);
      assert.strictEqual(loaded.system, false);
      assert.strictEqual(restored.getCurrentUserId(), "user-1");
      assert.strictEqual(restored.getSession<any>().role, "hr");
      // What was verified for the request only is still known as such
      assert.deepStrictEqual(restored.getSession().amr, ["mtls"]);
      assert.deepStrictEqual(restored.getSession().getPersistentAmr(), []);
      assert.deepStrictEqual(await restored.getInput(), { hello: "world" });
      // The context stays on the server
      assert.strictEqual(loaded.toDTO().context, undefined);
      assert.strictEqual(action.toDTO().context, undefined);
    }

    // The body of a request nobody read yet is not known here: callOperation() reads it
    const unread = new HttpContext("test.webda.io", "POST", "/x", "https", 443, {});
    unread.setBody(Readable.from([Buffer.from(body)]));
    const empty = new AsyncOperationAction("My.Operation", await this.newWebContext(unread));
    assert.strictEqual(empty.context.input, undefined);
  }

  @test
  async storesTheSystemAsAFlag() {
    for (const action of [
      new AsyncOperationAction("My.Operation", useSystem({ full: true })),
      new AsyncOperationAction({ operationId: "My.Operation", context: useSystem({ full: true }) })
    ]) {
      const { loaded, restored } = await this.throughStore(action);
      assert.strictEqual(loaded.system, true);
      assert.strictEqual(restored.isGlobalContext(), true);
      assert.strictEqual(restored.getCurrentUserId(), "system");
      assert.deepStrictEqual(await restored.getInput(), { full: true });
    }
  }

  @test
  async runsTheContextStoredByAnEarlierVersion() {
    // The whole context was stored
    const previous = {
      session: { userId: "user-1", identUsed: "ident-1", mfa: "none", amr: [], mfaVerifications: {} },
      input: { type: "Buffer", data: [...Buffer.from(JSON.stringify({ hello: "world" }))] },
      extensions: { operation: "My.Operation" },
      parameters: {},
      responseHeaders: {},
      flushed: false
    };
    const { restored } = await this.throughStore(
      new AsyncOperationAction({ operationId: "My.Operation", system: false, context: previous })
    );
    assert.strictEqual(restored.getCurrentUserId(), "user-1");
    assert.deepStrictEqual(await restored.getInput(), { hello: "world" });
  }
}

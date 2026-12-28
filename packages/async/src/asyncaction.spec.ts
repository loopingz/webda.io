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
import { AsyncTest, jobHeaders } from "../test/fixture.js";
import { AsyncAction, AsyncOperationAction, AsyncWebdaAction, getActionOperationContext } from "./asyncaction.model.js";

@suite
class AsyncActionTest extends AsyncTest {
  @test
  async testCanAct() {
    const action = await AsyncAction.create(<any>{ uuid: "canact", __secretKey: "test" });
    const context = await this.newContext();
    await assert.rejects(
      () => action.requireAct(context, "get"),
      /This model does not support any action: override canAct/
    );
    await assert.rejects(() => action.requireAct(context, "status"), /Only Job runner can call this action/);
    await assert.rejects(() => action.requireAct(context, "get_binary"), /Only Job runner can call this action/);
    context.getHttpContext()!.headers["x-job-hash"] = "hash";
    context.getHttpContext()!.headers["x-job-time"] = "time";
    await assert.rejects(() => action.requireAct(context, "get_binary"), /Invalid Job HMAC/);
    // The signature of the previous protocol covered the time only
    context.getHttpContext()!.headers["x-job-hash"] = crypto.createHmac("sha256", "test").update("time").digest("hex");
    await assert.rejects(() => action.requireAct(context, "get_binary"), /Invalid Job HMAC/);
    const headers = jobHeaders(action, (await context.getHttpContext()!.getRawBody()) ?? "", "get_binary");
    context.getHttpContext()!.headers["x-job-hash"] = headers["X-Job-Hash"];
    context.getHttpContext()!.headers["x-job-time"] = headers["X-Job-Time"];
    // A signature is the one of a purpose
    await assert.rejects(() => action.requireAct(context, "status"), /Invalid Job HMAC/);
    await assert.rejects(() => action.requireAct(context, "attach_binary"), /Invalid Job HMAC/);
    await action.requireAct(context, "get_binary");
    // Asked again for the same request, it is not verified twice
    await action.requireAct(context, "get_binary");
    const verify = sinon.stub(action, "verifyJobRequest").rejects("non-error");
    verify.callsFake(async () => {
      throw "non-error";
    });
    assert.strictEqual(await action.canAct(context, "status"), "non-error");
    verify.restore();
    // A refusal without reason is a plain Forbidden
    const canAct = sinon.stub(action, "canAct").resolves(false);
    await assert.rejects(
      () => action.requireAct(context, "status"),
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

  /**
   * A status report as a job runner sends it
   *
   * @param headers - the headers of the request
   * @param body - the report
   * @returns the context of the request
   */
  async report(headers: Record<string, string>, body?: any) {
    const context = await this.newWebContext(new HttpContext("test.webda.io", "POST", "/", "https", 443, headers));
    context.getHttpContext().setBody(body);
    return context;
  }

  @test
  async statusAction() {
    const action = await AsyncAction.create(<any>{ uuid: "status", __secretKey: "secret", status: "RUNNING" });
    const report = { status: "SUCCESS", results: { ok: true } };
    const headers = jobHeaders(action, report);
    const context = await this.report(headers, report);
    await action.statusAction(context);
    const res = JSON.parse(<string>context.getResponseBody());
    assert.strictEqual(res.status, "SUCCESS");
    assert.strictEqual(res.logs, undefined);
    assert.strictEqual(res.__secretKey, undefined);
    assert.strictEqual(res.__lastJobTime, undefined);
    assert.deepStrictEqual((await AsyncAction.ref(action.uuid).get()).results, { ok: true });

    // A time out of the window is refused, in the past and in the future
    for (const offset of [-600_000, 600_000]) {
      const time = (Date.now() + offset).toString();
      const stale = await this.report(jobHeaders(action, report, "status", time), report);
      await assert.rejects(() => action.requireAct(stale, "status"), /Invalid Job HMAC/);
    }
    // A report is an object
    for (const body of ["text", [1], null]) {
      const invalid = await this.report(jobHeaders(action, JSON.stringify(body)), JSON.stringify(body));
      await assert.rejects(() => action.statusAction(invalid), WebdaError.BadRequest);
    }

    // Missing secret key is rejected
    action.__secretKey = "";
    await assert.rejects(
      async () => action.requireAct(await this.report(headers, report), "status"),
      /Invalid Job HMAC/
    );
  }

  @test
  async signatureIsValidForOneRequest() {
    const stored = async () => (await AsyncAction.ref("replay").get()) as AsyncAction;
    await AsyncAction.create(<any>{ uuid: "replay", __secretKey: "secret", status: "STARTING" });
    const report = { status: "RUNNING" };
    const headers = jobHeaders(await stored(), report);
    await (await stored()).statusAction(await this.report(headers, report));
    assert.strictEqual((await stored()).status, "RUNNING");

    // The same headers again: with the same report, with another one, with none
    for (const body of [report, { status: "SUCCESS", results: { forged: true }, logs: ["forged"] }, undefined]) {
      const action = await stored();
      await assert.rejects(async () => action.statusAction(await this.report(headers, body)), /Invalid Job HMAC/);
    }
    // Headers that were never used do not sign another report, another job or another purpose
    const fresh = jobHeaders(await stored(), report);
    await assert.rejects(
      async () => (await stored()).statusAction(await this.report(fresh, { status: "SUCCESS" })),
      /Invalid Job HMAC/
    );
    const other = await AsyncAction.create(<any>{ uuid: "other", __secretKey: "secret", status: "STARTING" });
    await assert.rejects(async () => other.statusAction(await this.report(fresh, report)), /Invalid Job HMAC/);
    await assert.rejects(
      async () => (await stored()).requireAct(await this.report(fresh, report), "attach_binary"),
      /Invalid Job HMAC/
    );
    // A time that is not a timestamp in milliseconds, or an earlier one than the last accepted
    for (const time of [
      "1",
      "time",
      "1e12",
      `${Date.now()}0`,
      `${Date.now()}`.substring(0, 10),
      headers["X-Job-Time"]
    ]) {
      const action = await stored();
      await assert.rejects(
        async () => action.statusAction(await this.report(jobHeaders(action, report, "status", time), report)),
        /Invalid Job HMAC/,
        time
      );
    }
    const earlier = (Number(headers["X-Job-Time"]) - 1).toString();
    await assert.rejects(
      async () =>
        (await stored()).statusAction(await this.report(jobHeaders(await stored(), report, "status", earlier), report)),
      /Invalid Job HMAC/
    );
    const state = await stored();
    assert.strictEqual(state.status, "RUNNING");
    assert.strictEqual(state.results, undefined);
    assert.strictEqual(state.logs, undefined);

    // Two requests with the same valid signature reaching two replicas: one is accepted
    const [first, second] = [await stored(), await stored()];
    const results = await Promise.allSettled([
      (async () => first.requireAct(await this.report(fresh, report), "status"))(),
      (async () => second.requireAct(await this.report(fresh, report), "status"))()
    ]);
    assert.deepStrictEqual(results.map(r => r.status).sort(), ["fulfilled", "rejected"]);
    // An action that was not prepared for a job has no signature
    const action = await stored();
    (action as any).__lastJobTime = undefined;
    await assert.rejects(
      async () => action.requireAct(await this.report(jobHeaders(action, report), report), "status"),
      /Invalid Job HMAC/
    );
  }

  @test
  async jobDefinition() {
    const session = new Session();
    session.login("launcher", "ident");
    const context = new SimpleOperationContext();
    context.setSession(session);
    context.setInput(Buffer.from(JSON.stringify({ card: "4111" })));
    const action = new AsyncOperationAction("Billing.Charge", context as any);
    Object.assign(action, { uuid: "definition", __secretKey: "secret", status: "STARTING", logs: ["line"] });
    await action.save();
    const send = async (report: any) => {
      const stored = (await AsyncOperationAction.ref("definition").get()) as AsyncOperationAction;
      const ctx = await this.report(jobHeaders(stored, report), report);
      await stored.statusAction(ctx);
      return <string>ctx.getResponseBody();
    };
    // The report that starts the job receives what it runs with, never the secret
    const started = await send({ status: "RUNNING" });
    assert.strictEqual(JSON.parse(started).operationId, "Billing.Charge");
    assert.strictEqual(JSON.parse(started).context.session.userId, "launcher");
    assert.ok(!started.includes("secret"), started);
    // The following ones do not receive the launcher session and input again
    for (const report of [{ logs: ["progress"] }, { status: "SUCCESS", results: { done: true } }]) {
      const answer = await send(report);
      assert.strictEqual(JSON.parse(answer).operationId, "Billing.Charge");
      assert.strictEqual(JSON.parse(answer).context, undefined);
      assert.ok(!answer.includes("launcher") && !answer.includes("secret") && !answer.includes("4111"), answer);
    }
    // An action without context has none to give
    assert.strictEqual(new AsyncWebdaAction("service", "method").getJobDefinition(true).context, undefined);
    assert.strictEqual(new AsyncWebdaAction("service", "method").getJobDefinition(true).serviceName, "service");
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
